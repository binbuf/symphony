import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertValidModelCatalog, clearCatalogCache, getProviderCatalog, validateModelCatalog } from '../src/catalog.js';
import { DEFAULTS, loadConfig, resolveSession, configToYaml } from '../src/config.js';
import { resolvePaths, taskSetOverrides } from '../src/paths.js';
import { UsageError } from '../src/util.js';
import { makeFakeBin, tempDir } from './helpers.js';

test('pilot config is opt-in, strict, round trips and inherits only the durable root across sets', () => {
  const p = resolvePaths(tempDir('symphony-profile-'));
  writeFileSync(p.rootConfig, '{}');
  const legacy = loadConfig(p).config;
  assert.equal(legacy.execution.profile, 'standard');
  assert.equal(legacy.limits.workspaceTtlHours, undefined);
  assert.equal(p.workspacesDir, join(homedir(), '.symphony', 'workspaces'));
  writeFileSync(p.rootConfig, `execution: {profile: trusted_local}
limits:
  maxMinutesPerRun: 60
  maxSessionsPerRun: 9
  workspaceTtlHours: 72
  strictPerCallBudget: false
  acknowledgeUnmeteredRoutes: [{provider: codex, model: m, variant: high}]
paths: {docs: elsewhere, workspacesDir: "~/private"}
`);
  const cfg = loadConfig(p).config;
  assert.equal(cfg.execution.profile, 'trusted_local');
  const overrides = taskSetOverrides(cfg.paths, 'pilot', {});
  assert.equal(overrides.docs, undefined);
  assert.equal(resolvePaths(p.root, overrides).workspacesDir, join(homedir(), 'private'));
  assert.equal(taskSetOverrides(cfg.paths, 'pilot', { workspacesDir: '../x' }).workspacesDir, '../x');
  writeFileSync(p.rootConfig, configToYaml(cfg));
  const again = loadConfig(p).config;
  assert.deepEqual(again.limits, cfg.limits);
  assert.equal(again.execution.profile, 'trusted_local');
  for (const bad of ['execution: {profile: hardened}', 'limits: {workspaceTtlHours: 0}',
    'limits: {maxMinutesPerRun: .inf}', 'limits: {acknowledgeUnmeteredRoutes: true}', 'paths: {workspacesDir: ""}']) {
    writeFileSync(p.rootConfig, bad);
    assert.throws(() => loadConfig(p), UsageError);
  }
});

test('dual-location YAML config discovery, --config override, and legacy JSON error', () => {
  const dir = tempDir('symphony-cfg-');
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  const paths = resolvePaths(dir);
  // Legacy JSON only -> clear error directing migrate.
  writeFileSync(paths.configLegacy, '{}');
  assert.throws(() => loadConfig(paths), (e: unknown) => e instanceof UsageError && /symphony migrate/.test((e as Error).message));

  // Installed YAML wins over legacy JSON.
  writeFileSync(paths.config, 'models:\n  workhorse:\n    provider: fake\n    model: installed-model\nadvisor:\n  enabled: false\nwatch:\n  enabled: false\ntimeoutCheck:\n  enabled: false\n');
  const installed = loadConfig(paths);
  assert.equal(installed.fileExists, true);
  assert.equal(installed.location.kind, 'installed');
  assert.equal((installed.config.models.workhorse as { model: string }).model, 'installed-model');

  // Main-repo root config is the next fallback.
  const dir2 = tempDir('symphony-cfg2-');
  const paths2 = resolvePaths(dir2);
  writeFileSync(join(dir2, 'symphony.config.yaml'), 'models:\n  workhorse:\n    provider: fake\n    model: root-model\n');
  const root = loadConfig(paths2);
  assert.equal(root.location.kind, 'root');
  assert.equal((root.config.models.workhorse as { model: string }).model, 'root-model');

  // Explicit --config wins over both.
  const explicit = join(dir2, 'custom.yaml');
  writeFileSync(explicit, 'models:\n  workhorse:\n    provider: fake\n    model: explicit-model\n');
  const exp = loadConfig(paths2, { configPath: explicit });
  assert.equal(exp.location.kind, 'explicit');
  assert.equal((exp.config.models.workhorse as { model: string }).model, 'explicit-model');
});

test('strict YAML schema rejects removed stanzas and reports path-based errors', () => {
  const dir = tempDir('symphony-cfg3-');
  const paths = resolvePaths(dir);
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  writeFileSync(paths.config, 'jev:\n  enabled: true\n');
  assert.throws(() => loadConfig(paths), (e: unknown) => e instanceof UsageError && /jev/.test((e as Error).message));
  writeFileSync(paths.config, 'flex:\n  onUnavailable: fallback\n');
  assert.throws(() => loadConfig(paths), (e: unknown) => e instanceof UsageError && /flex\.onUnavailable/.test((e as Error).message));
});

test('flex defaults never silently switch to standard pricing', () => {
  const dir = tempDir('symphony-cfg4-');
  const paths = resolvePaths(dir);
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  writeFileSync(paths.config, 'flex:\n  variantPrefix: "flex-"\n');
  const { config } = loadConfig(paths);
  assert.equal(config.flex.onUnavailable, 'wait');
  assert.equal(config.flex.maxWaitMin, 0);
  assert.equal(config.flex.onMaxWaitExceeded, 'block');
});

test('override precedence: CLI > env > human task front matter > assigned role > workhorse', () => {
  const config = { ...DEFAULTS, models: {
    ...DEFAULTS.models,
    workhorse: { provider: 'fake' as const, model: 'wh' },
    art: { provider: 'fake' as const, model: 'art-model' },
    escalation: { provider: 'fake' as const, model: 'esc' },
  } };
  const task = {
    id: 'T01', num: 1, title: 't', phase: 'p', order: 0,
    meta: { role: 'art', model: 'human-model', provider: 'fake' },
  };
  const human = resolveSession(config, { task, assignedRole: 'escalation' });
  assert.equal(human.spec.model, 'human-model');
  assert.equal(human.spec.role, 'art');

  const env = resolveSession(config, { task, assignedRole: 'escalation', env: { SYMPHONY_MODEL: 'env-model', SYMPHONY_ROLE: 'workhorse' } });
  assert.equal(env.spec.model, 'env-model');
  assert.equal(env.spec.role, 'workhorse');

  const cli = resolveSession(config, { task, assignedRole: 'escalation', cli: { role: 'workhorse', model: 'cli-model' } });
  assert.equal(cli.spec.model, 'cli-model');
  assert.equal(cli.spec.role, 'workhorse');

  const assigned = resolveSession(config, { task: { ...task, meta: {} }, assignedRole: 'escalation' });
  assert.equal(assigned.spec.model, 'esc');
  assert.equal(assigned.spec.role, 'escalation');

  const dflt = resolveSession(config, {});
  assert.equal(dflt.spec.model, 'wh');
  assert.equal(dflt.spec.role, 'workhorse');
});

test('live catalog validation rejects unconfirmed slugs loudly without substitution and checks variants', () => {
  clearCatalogCache();
  const dir = tempDir('symphony-catalog-');
  const bin = makeFakeBin(dir, 'codex', `
    const args = process.argv.slice(2).join(' ');
    if (args.includes('models')) {
      process.stdout.write(JSON.stringify({ models: [
        { id: 'gpt-6-astra', supported_reasoning_efforts: ['low', 'medium', 'high'] },
        { id: 'gpt-6-sol', supported_reasoning_efforts: ['low', 'high'] }
      ] }));
      process.exit(0);
    }
    process.exit(1);
  `);
  const config = {
    ...DEFAULTS,
    providers: { ...DEFAULTS.providers, codex: { bin, extraArgs: [] } },
    models: {
      ...DEFAULTS.models,
      author: { provider: 'codex' as const, model: 'gpt-6.3-astra', variant: 'high' },
    },
  };
  const catalog = getProviderCatalog('codex', bin, { refresh: true });
  assert.equal(catalog.available, true);
  const results = validateModelCatalog(config, { roles: ['author'], refresh: true });
  assert.equal(results[0].ok, false);
  assert.match(results[0].error ?? '', /gpt-6\.3-astra/);
  assert.match(results[0].error ?? '', /gpt-6-astra/);
  assert.throws(() => assertValidModelCatalog(config, { roles: ['author'], refresh: true }), (e: unknown) => e instanceof UsageError && e.exitCode === 4 && /not found/.test(e.message));

  const good = { ...config, models: { ...config.models, author: { provider: 'codex' as const, model: 'gpt-6-astra', variant: 'high' } } };
  assert.equal(assertValidModelCatalog(good, { roles: ['author'], refresh: true })[0].ok, true);
  const badVariant = { ...config, models: { ...config.models, author: { provider: 'codex' as const, model: 'gpt-6-sol', variant: 'medium' } } };
  assert.throws(() => assertValidModelCatalog(badVariant, { roles: ['author'], refresh: true }), /variant/);
});

test('OpenCode catalog parses provider/model variants and validates confirmed workhorse slug', () => {
  clearCatalogCache();
  const dir = tempDir('symphony-oc-');
  const bin = makeFakeBin(dir, 'opencode', `
    const args = process.argv.slice(2).join(' ');
    if (args === 'api GET /api/model') {
      process.stdout.write(JSON.stringify({ data: [
        { providerID: 'deepinfra', id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', variants: [{ id: 'high' }, { id: 'flex-high' }] }
      ] }));
      process.exit(0);
    }
    process.exit(1);
  `);
  const config = {
    ...DEFAULTS,
    providers: { ...DEFAULTS.providers, opencode: { bin, extraArgs: [] } },
    models: { ...DEFAULTS.models, workhorse: { provider: 'opencode' as const, modelProvider: 'deepinfra', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', variant: 'high' } },
  };
  const r = assertValidModelCatalog(config, { roles: ['workhorse'], refresh: true });
  assert.equal(r[0].ok, true);
  assert.equal(r[0].model, 'deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1214');
});

test('advisor challenge cap accepts only zero or one, disabled persists', () => {
  const p = resolvePaths(tempDir('advisor-cap-'));
  for (const bad of ['2', '-1', '1.5', 'true', '"1"']) {
    writeFileSync(p.rootConfig, 'advisor: {adjudication: {maxRebuttals: ' + bad + '}}');
    assert.throws(() => loadConfig(p), /maxRebuttals/);
  }
  writeFileSync(p.rootConfig, 'advisor: {adjudication: {typo: true}}');
  assert.throws(() => loadConfig(p), /typo/);
  writeFileSync(p.rootConfig, 'advisor: {adjudication: {enabled: false, maxRebuttals: 0}}');
  const cfg = loadConfig(p).config;
  writeFileSync(p.rootConfig, configToYaml(cfg));
  assert.deepEqual(loadConfig(p).config.advisor.adjudication, { enabled: false, maxRebuttals: 0 });
});
