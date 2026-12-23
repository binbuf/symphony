import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULTS, isFlexVariant, loadConfig } from '../src/config.js';
import { resolveFlexDecision } from '../src/ralph/index.js';
import { resolvePaths } from '../src/paths.js';
import { UsageError } from '../src/util.js';

function paths(): ReturnType<typeof resolvePaths> {
  const dir = mkdtempSync(join(tmpdir(), 'symphony-flex-'));
  const p = resolvePaths(dir);
  mkdirSync(p.symphony, { recursive: true });
  return p;
}

test('v2 flex defaults to waiting, never silently switches to standard pricing, and detects flex variants', () => {
  assert.deepEqual(DEFAULTS.flex, {
    variantPrefix: 'flex-',
    variants: [],
    onUnavailable: 'wait',
    pollIntervalSec: 60,
    maxWaitMin: 0,
    onMaxWaitExceeded: 'block',
  });
  const p = paths();
  const { config } = loadConfig(p, {});
  assert.equal(isFlexVariant(config, 'flex-high'), true);
  assert.equal(isFlexVariant(config, 'high'), false);
  assert.equal(isFlexVariant(config, undefined), false);

  writeFileSync(p.config, `flex:
  variantPrefix: "eco-"
  variants: ["cheap"]
  onUnavailable: block
  pollIntervalSec: 0
  maxWaitMin: 30
`);
  const c = loadConfig(p, {}).config;
  assert.equal(isFlexVariant(c, 'eco-low'), true);
  assert.equal(isFlexVariant(c, 'flex-high'), false);
  assert.equal(isFlexVariant(c, 'cheap'), true);
  assert.equal(c.flex.onUnavailable, 'block');
  assert.equal(c.flex.pollIntervalSec, 0);
  assert.equal(c.flex.maxWaitMin, 30);
  assert.equal(c.flex.onMaxWaitExceeded, 'block');
});

test('flex schema rejects removed pollSec/fallback and invalid values with path-based errors', () => {
  const p = paths();
  writeFileSync(p.config, 'flex:\n  pollSec: 30\n');
  assert.throws(() => loadConfig(p, {}), (e: unknown) => e instanceof UsageError && /pollSec/.test(e.message));
  writeFileSync(p.config, 'flex:\n  onUnavailable: fallback\n');
  assert.throws(() => loadConfig(p, {}), (e: unknown) => e instanceof UsageError && /flex\.onUnavailable/.test(e.message));
  writeFileSync(p.config, 'flex:\n  variantPrefix: 7\n');
  assert.throws(() => loadConfig(p, {}), (e: unknown) => e instanceof UsageError && /flex\.variantPrefix/.test(e.message));
});

test('flex decision policy is explicit-spend safe', () => {
  const wait = resolveFlexDecision(DEFAULTS, 'flex-high', 'rate_limit', 'flex capacity unavailable');
  assert.equal(wait.action, 'wait');
  const block = resolveFlexDecision({ ...DEFAULTS, flex: { ...DEFAULTS.flex, onUnavailable: 'block' } }, 'flex-high', 'overloaded', 'capacity');
  assert.equal(block.action, 'block');
  const standard = resolveFlexDecision({ ...DEFAULTS, flex: { ...DEFAULTS.flex, onUnavailable: 'standard' } }, 'flex-high', 'rate_limit', 'capacity');
  assert.equal(standard.action, 'standard');
  assert.equal(standard.standardVariant, 'high');
  assert.equal(resolveFlexDecision(DEFAULTS, 'high', 'rate_limit', 'capacity').action, 'fail');
});
