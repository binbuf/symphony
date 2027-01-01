import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { criterionEvidenceHash, type AcceptanceCriterion, type GateResult } from '../src/acceptance.js';
import { assertAuxiliaryReadOnly, assertGoalModeConfig } from '../src/advisor/index.js';
import { DEFAULTS, loadConfig } from '../src/config.js';
import {
  atomicReplaceIndexPreserving,
  commitAll,
  commitExactTree,
  commitTreeRevision,
  createCheckpoint,
  EMPTY_TREE_SHA,
  reconcileStaleIndexLock,
  resolveBaselineRef,
  restoreCheckpoint,
  snapshotProtectedDocs,
  worktreeRevision,
} from '../src/git.js';
import {
  buildDesignManifest,
  computeProgressVector,
  enqueuePostTaskReviewsInTx,
  evaluateProgress,
  hasDeterministicStopVerification,
  hasSemanticProgress,
  isArtPassApplicable,
  loadGoalsDoc,
  parseAndValidateGapResponse,
  parseGoalsDoc,
  progressStateKey,
  resolveExecutionMode,
  resolveGoalVerifyPlan,
  resolveProtectedPaths,
  validateTaskSpecMarkdown,
  runLiveGapAnalysis,
} from '../src/goals/index.js';
import { resolvePaths } from '../src/paths.js';
import { validatePivotProposal } from '../src/ralph/pivot.js';
import { LATEST_SCHEMA_VERSION, openMemoryStore, openStore, type GoalRow } from '../src/store/index.js';
import { MIGRATIONS } from '../src/store/schema.js';
import { gitRepo, tempDir } from './helpers.js';
import { executeReviewPass } from '../src/goals/review.js';
import { UsageError } from '../src/util.js';

const NODE_PASS = `${JSON.stringify(process.execPath)} -e "process.exit(0)"`;

function gitOut(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

const nestedSpec = '## Goal\n### Motivation\nKeep all rows.\n## Scope\n### Storage\n#### Details\nPersist each row.\n## Done when\n### Checks\nReload all rows.';

test('task spec accepts nested text, retains level-three sections and rejects empty headings', () => {
  assert.deepEqual(validateTaskSpecMarkdown(nestedSpec.replaceAll('\n', '\r\n')), []);
  assert.deepEqual(validateTaskSpecMarkdown('### Goal\nKeep all rows\n### Scope\nSave imports\n### Done when\nReload imports'), []);
  for (const empty of ['### Storage\n#### Details', '### Storage\n## Notes\nUnrelated material', '# Another task\nOther text']) {
    const errors = validateTaskSpecMarkdown(nestedSpec.replace('### Storage\n#### Details\nPersist each row.', empty));
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Scope/);
  }
  assert.match(validateTaskSpecMarkdown(nestedSpec.replace('## Scope', '~~~\n## Scope\n~~~'))[0], /Scope/);
});

function plannerFixture() {
  const response = {
    decision: 'next_task', rationale: 'Investigate the lost rows',
    goalStatuses: [{ id: 'G01', status: 'partial' }],
    gaps: [{ key: 'save', goalIds: ['G01'], summary: 'Rows lost' }],
    nextTask: {
      title: 'Save rows', approach: 'Atomic save', goalIds: ['G01'], gapKey: 'save',
      selectionRationale: 'Blocks imports', alternativesDeferred: 'Polish later',
      verifyProfiles: ['unit'], specMarkdown: nestedSpec,
    },
  };
  const prompts: string[] = [];
  async function run(correction: unknown) {
    return runLiveGapAnalysis({
      config: DEFAULTS, prompt: 'Original evidence',
      validationCtx: { activeGoals: toGoalRows(parseGoalsDoc(validGoalsMd())).slice(0, 1), allowedVerifyProfiles: ['unit'] },
      runSession: async ({ prompt }) => {
        prompts.push(prompt);
        return { ok: true, sessionId: 'session-' + prompts.length, costUsd: 1,
          text: prompts.length === 1 ? JSON.stringify(response) : typeof correction === 'string' ? correction : JSON.stringify(correction) };
      },
    });
  }
  return { response, prompts, run };
}

test('a valid nested task is selected without spending a correction', async () => {
  const { run, prompts } = plannerFixture();
  const result = await run({});
  assert.ok(result.ok, result.error);
  assert.equal(prompts.length, 1);
});

test('a spec correction preserves valid fields even if a full rewrite regresses them', async () => {
  const { run, response, prompts } = plannerFixture();
  response.rationale = 'x'.repeat(15000);
  response.nextTask.specMarkdown = '## Goal\nKeep rows\n## Scope\n### Missing content\n## Done when\nReopen all rows';
  const result = await run({ ...response, rationale: 'different', goalStatuses: [], nextTask: {
    ...response.nextTask, title: 'Replace rows', specMarkdown: nestedSpec, approach: 'a'.repeat(831), verifyProfiles: [],
  } });
  assert.ok(result.ok, result.error);
  assert.match(prompts[1], /Missing content/);
  assert.doesNotMatch(prompts[1], /xxxxx/);
  assert.equal(result.response!.rationale, response.rationale);
  assert.equal(result.response!.nextTask!.specMarkdown, nestedSpec);
  assert.equal(result.response!.nextTask!.title, 'Save rows');
  assert.equal(result.response!.nextTask!.approach, 'Atomic save');
  assert.deepEqual(result.response!.nextTask!.verifyProfiles, ['unit']);
  assert.equal(result.costUsd, 2);
  assert.equal(result.sessionId, 'session-2');
});

test('one repair can address both length and Markdown issues', async () => {
  const { run, response, prompts } = plannerFixture();
  response.nextTask.approach = 'a'.repeat(501);
  response.nextTask.specMarkdown = 'incomplete';
  const result = await run({ nextTask: { approach: 'Atomic save', specMarkdown: nestedSpec } });
  assert.ok(result.ok, result.error);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /500/);
  assert.equal(result.response!.nextTask!.approach, 'Atomic save');
});

test('invalid task text repairs fail closed after one retry', async () => {
  for (const patch of [
    { decision: 'blocked', nextTask: { approach: 'Atomic save' } },
    { nextTask: { approach: 'x'.repeat(501) } },
    { nextTask: { approach: 'Atomic save', command: 'exit 0' } },
    { nextTask: {} },
    '{"nextTask":{"approach":"a","approach":"b"}}',
  ]) {
    const { run, response, prompts } = plannerFixture();
    response.nextTask.approach = 'a'.repeat(501);
    const result = await run(patch);
    assert.equal(result.ok, false);
    assert.equal(result.response, undefined);
    assert.match(result.error!, /after one correction/);
    assert.equal(prompts.length, 2);
  }
});

test('revalidate the merged decision and keep full correction for inconsistent decisions', async () => {
  const first = plannerFixture();
  first.response.nextTask.approach = 'a'.repeat(501);
  first.response.nextTask.verifyProfiles = ['unknown'];
  const result = await first.run({ nextTask: { approach: 'Atomic save' } });
  assert.match(result.error!, /verifyProfiles/);
  const second = plannerFixture();
  const valid = structuredClone(second.response);
  second.response.goalStatuses = [];
  assert.ok((await second.run(valid)).ok);
  assert.match(second.prompts[1], /previous answer failed validation/);
});

function validGoalsMd(extra = ''): string {
  return `---
verify: ${JSON.stringify(NODE_PASS)}
designDocs:
  - docs/design
---
# Project Goals

## Intent
Ship a reliable CLI tool.

## Goals

### G01 [must] Core implementation
Implement core feature cleanly.

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "core_diff",
      "text": "Core file changed",
      "blocking": true,
      "gates": [{ "kind": "diff", "paths": ["src/"] }]
    }
  ]
}
\`\`\`

### G02 Untitled priority defaults to must
Must also work without explicit tag.

### G03 [should] [art] Polished UI
Optional visual polish.

## Global Acceptance

\`\`\`symphony-acceptance
{
  "version": 2,
  "criteria": [
    {
      "id": "global_ok",
      "text": "Global verify passes",
      "blocking": true,
      "gates": [{ "kind": "verify", "command": ${JSON.stringify(NODE_PASS)} }]
    }
  ]
}
\`\`\`
${extra}
`;
}

function toGoalRows(parsed: ReturnType<typeof parseGoalsDoc>): GoalRow[] {
  return parsed.goals.map((g, i) => ({
    id: g.id,
    task_set: 'default',
    priority: g.priority,
    tags_json: JSON.stringify(g.tags),
    tags: g.tags,
    title: g.title,
    description: g.description,
    acceptance_json: g.acceptance ? JSON.stringify(g.acceptance) : null,
    sort_order: i + 1,
    status: 'unmet',
    evidence_summary: null,
    remaining_summary: null,
    last_assessed_cycle: null,
    content_hash: g.contentHash,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }));
}

// ── 1. Config, Mode Resolution & Fail-Closed Preflight ────────────────────────
test('execution.mode defaults to roadmap and mode: auto fails closed on ambiguity', () => {
  const dir = tempDir('symphony-mode-');
  const paths = resolvePaths(dir);
  assert.equal(DEFAULTS.execution.mode, 'roadmap');
  assert.equal(resolveExecutionMode(paths, DEFAULTS), 'roadmap');

  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(paths.roadmap, '# Roadmap\n\n- [ ] T01 — A\n');
  writeFileSync(paths.goals, validGoalsMd());

  const autoCfg = { ...DEFAULTS, execution: { ...DEFAULTS.execution, mode: 'auto' as const } };
  assert.throws(
    () => resolveExecutionMode(paths, autoCfg),
    /both.*exist/i,
    'auto mode must fail closed when both ROADMAP.md and GOALS.md exist',
  );
  assert.equal(resolveExecutionMode(paths, autoCfg, { cli: { mode: 'goals' } }), 'goals');
  assert.equal(resolveExecutionMode(paths, autoCfg, { cli: { mode: 'roadmap' } }), 'roadmap');

  // Goals-only directory resolves to goals in auto mode.
  const dir2 = tempDir('symphony-mode-goals-');
  const paths2 = resolvePaths(dir2);
  mkdirSync(join(dir2, 'docs'), { recursive: true });
  writeFileSync(paths2.goals, validGoalsMd());
  assert.equal(resolveExecutionMode(paths2, autoCfg), 'goals');
});

test('fail-closed read-only enforcement for goal-mode roles including art and stop approval', () => {
  const baseFake = {
    ...DEFAULTS,
    goals: { ...DEFAULTS.goals, artPass: { ...DEFAULTS.goals.artPass, role: 'art' as const } },
    models: {
      workhorse: { provider: 'fake' as const, model: 'test' },
      art: { provider: 'cursor' as const, model: 'auto' }, // cursor has readOnlyEnforcement: 'none'
      escalation: { provider: 'fake' as const, model: 'test' },
      author: { provider: 'fake' as const, model: 'test' },
      advisor: { provider: 'fake' as const, model: 'test' },
      utility: { role: 'workhorse' as const },
    },
    advisor: { ...DEFAULTS.advisor, enabled: true },
    watch: { ...DEFAULTS.watch, enabled: false },
    timeoutCheck: { ...DEFAULTS.timeoutCheck, enabled: false },
  };

  // In roadmap mode, models.art is not an auxiliary read-only role, so this passes.
  assert.doesNotThrow(() => assertAuxiliaryReadOnly(baseFake, [], { mode: 'roadmap' }));

  // In goals mode with artPass enabled, cursor (readOnlyEnforcement: 'none') must fail closed with exit 4.
  assert.throws(
    () => assertAuxiliaryReadOnly(baseFake, [], { mode: 'goals' }),
    (e: unknown) => (e as { exitCode?: number }).exitCode === 4 && /read-only/i.test(String(e)),
  );

  // requireAdvisorStopApproval: true with advisor.enabled: false must fail closed with exit 4.
  const badStopCfg = {
    ...baseFake,
    models: { ...baseFake.models, art: { provider: 'fake' as const, model: 'test' } },
    advisor: { ...DEFAULTS.advisor, enabled: false },
    goals: { ...DEFAULTS.goals, requireAdvisorStopApproval: true },
  };
  assert.throws(
    () => assertGoalModeConfig(badStopCfg),
    (e: unknown) => (e as { exitCode?: number }).exitCode === 4 && /requireAdvisorStopApproval/i.test(String(e)),
  );
  assert.throws(
    () => assertAuxiliaryReadOnly(badStopCfg, [], { mode: 'goals' }),
    (e: unknown) => (e as { exitCode?: number }).exitCode === 4,
  );
});

// ── 2. Strict GOALS.md Parser ─────────────────────────────────────────────────
test('GOALS.md parser enforces version:2 JSON, section scoping, default must priority, and fails closed on YAML/duplicates', () => {
  const parsed = parseGoalsDoc(validGoalsMd());
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.goals.length, 3);
  assert.equal(parsed.goals[0].id, 'G01');
  assert.equal(parsed.goals[0].priority, 'must');
  assert.ok(parsed.goals[0].acceptance);
  assert.equal(parsed.goals[1].id, 'G02');
  assert.equal(parsed.goals[1].priority, 'must', 'untagged goal must default to must');
  assert.equal(parsed.goals[2].id, 'G03');
  assert.equal(parsed.goals[2].priority, 'should');
  assert.deepEqual(parsed.goals[2].tags, ['art']);
  assert.ok(parsed.globalAcceptance);
  assert.equal(parsed.globalAcceptance.criteria[0].id, 'global_ok');

  // Rejects YAML inside symphony-acceptance (parseGoalsDoc records errors; loadGoalsDoc throws).
  const badYaml = parseGoalsDoc(`# Goals\n\n## Goals\n\n### G01 [must] Bad YAML\n\n\`\`\`symphony-acceptance\nversion: 2\ncriteria: []\n\`\`\`\n`);
  assert.ok(badYaml.errors.length > 0 && /JSON/i.test(badYaml.errors.join(' ')), `expected JSON error, got: ${badYaml.errors.join('; ')}`);

  const dir = tempDir('symphony-bad-goals-');
  const badFile = join(dir, 'GOALS.md');
  writeFileSync(badFile, `# Goals\n\n## Goals\n\n### G01 [must] Bad YAML\n\n\`\`\`symphony-acceptance\nversion: 2\ncriteria: []\n\`\`\`\n`);
  assert.throws(() => loadGoalsDoc(badFile), /JSON/i);

  // Rejects >1 acceptance block per goal.
  const twoPerGoal = parseGoalsDoc(`# Goals\n\n## Goals\n\n### G01 [must] Two blocks\n\n\`\`\`symphony-acceptance\n{"version":2,"criteria":[{"id":"a","text":"a","gates":[{"kind":"diff"}]}]}\n\`\`\`\n\n\`\`\`symphony-acceptance\n{"version":2,"criteria":[{"id":"b","text":"b","gates":[{"kind":"diff"}]}]}\n\`\`\`\n`);
  assert.ok(twoPerGoal.errors.length > 0 && /one|multiple/i.test(twoPerGoal.errors.join(' ')), `got: ${twoPerGoal.errors.join('; ')}`);

  // Rejects >1 global acceptance block.
  const twoGlobal = parseGoalsDoc(validGoalsMd(`\n\`\`\`symphony-acceptance\n{"version":2,"criteria":[{"id":"g2","text":"g2","gates":[{"kind":"diff"}]}]}\n\`\`\`\n`));
  assert.ok(twoGlobal.errors.length > 0 && /global|multiple|one/i.test(twoGlobal.errors.join(' ')), `got: ${twoGlobal.errors.join('; ')}`);

  // Rejects duplicate goal IDs.
  const dupIds = parseGoalsDoc(`# Goals\n\n## Goals\n\n### G01 [must] First\nA\n\n### G01 [must] Second\nB\n`);
  assert.ok(dupIds.errors.length > 0 && /duplicate/i.test(dupIds.errors.join(' ')), `got: ${dupIds.errors.join('; ')}`);

  // Rejects empty goals file.
  const empty = parseGoalsDoc(`# Goals\n\nNo goals here.\n`);
  assert.ok(empty.errors.length > 0, 'empty goals file must produce parser error');

  // Regression Fix 2a: Empty `## Goals` with `## Non-Goals` must NEVER turn non-goals into mandatory goals!
  const emptyGoalsWithNonGoals = parseGoalsDoc(`# Project\n\n## Goals\n\n## Non-Goals\n- Do not build mobile app\n- Do not support IE11\n`);
  assert.equal(emptyGoalsWithNonGoals.goals.length, 0, 'non-goals must never be parsed as goals');
  assert.ok(emptyGoalsWithNonGoals.errors.length > 0, 'empty ## Goals with ## Non-Goals must fail with error');

  // Regression Fix 2b: Missing `## Goals` when other H2 sections exist must NEVER turn Non-Goals/Intent into goals!
  const missingGoalsSection = parseGoalsDoc(`# Project\n\n## Intent\nBuild a tool.\n\n## Non-Goals\n- Never do X\n`);
  assert.equal(missingGoalsSection.goals.length, 0, 'missing ## Goals must never scan ## Non-Goals');
  assert.ok(missingGoalsSection.errors.length > 0 && /## Goals/i.test(missingGoalsSection.errors.join(' ')));

  // Regression Fix 2c: Mixed heading/bullet formats must be rejected rather than silently omitting goals!
  const mixedBulletBeforeH3 = parseGoalsDoc(`# Goals\n\n## Goals\n- G01 [must] Bullet goal\n\n### G02 [must] Heading goal\nDetails.\n`);
  assert.ok(mixedBulletBeforeH3.errors.length > 0 && /mixes/i.test(mixedBulletBeforeH3.errors.join(' ')), `expected mixed-format error, got: ${mixedBulletBeforeH3.errors.join('; ')}`);

  const mixedBulletAfterH3 = parseGoalsDoc(`# Goals\n\n## Goals\n\n### G01 [must] Heading goal\n- Normal detail bullet\n\n- G02 [must] Stranded bullet goal\n`);
  assert.ok(mixedBulletAfterH3.errors.length > 0 && /mixes/i.test(mixedBulletAfterH3.errors.join(' ')), `expected mixed-format error, got: ${mixedBulletAfterH3.errors.join('; ')}`);

  // Pure bullet list under `## Goals` parses cleanly with zero errors.
  const pureBullets = parseGoalsDoc(`# Goals\n\n## Goals\n- G01 [must] First bullet goal\n- G02 [should] Second bullet goal\n`);
  assert.deepEqual(pureBullets.errors, []);
  assert.deepEqual(pureBullets.goals.map((g) => `${g.id}:${g.priority}`), ['G01:must', 'G02:should']);

  // Normal description bullets inside `### G01` remain valid!
  const normalSubBullets = parseGoalsDoc(`# Goals\n\n## Goals\n\n### G01 [must] Auth\n- Support login\n- Support logout\n`);
  assert.deepEqual(normalSubBullets.errors, []);
  assert.equal(normalSubBullets.goals.length, 1);
});

// ── 3. Protected Git Trees, Lock-First Index Swap & Stale-Lock Recovery ───────
test('commitTreeSha preserves tracked protected docs in HEAD while nonProtectedTreeSha excludes them', () => {
  const dir = tempDir('symphony-git-trees-');
  gitRepo(dir);
  mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'GOALS.md'), '# Original Goals\n');
  writeFileSync(join(dir, 'docs', 'design', 'arch.md'), '# Original Arch\n');
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 1;\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'add tracked docs and app']);

  const protectedPaths = ['docs/GOALS.md', 'docs/design'];

  // Operator edits protected docs AND agent edits src/app.ts.
  writeFileSync(join(dir, 'docs', 'GOALS.md'), '# Operator Uncommitted Goal Edit\n');
  writeFileSync(join(dir, 'docs', 'design', 'arch.md'), '# Operator Staged Design Edit\n');
  execFileSync('git', ['-C', dir, 'add', 'docs/design/arch.md']);
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 2;\n');

  const commitRev = commitTreeRevision(dir, protectedPaths);
  const nonProtRev = worktreeRevision(dir, protectedPaths);
  assert.ok(commitRev && nonProtRev);
  assert.notEqual(commitRev.tree, nonProtRev.tree, 'commitTreeSha and nonProtectedTreeSha must differ when tracked protected docs exist');

  // Commit using commitExactTree with commitTreeSha & preserveIndexFor.
  const outcome = commitExactTree(dir, commitRev.tree, 'D01: update app [done]', {
    preserveIndexFor: protectedPaths,
    runId: 'run-test-1',
  });
  assert.equal(outcome.status, 'committed');

  // Tracked docs/GOALS.md and docs/design/arch.md MUST still exist in HEAD with their original HEAD blobs!
  const treeListing = gitOut(dir, ['ls-tree', '-r', '--name-only', 'HEAD']).split(/\r?\n/);
  assert.ok(treeListing.includes('docs/GOALS.md'), 'GOALS.md must NOT be deleted from HEAD');
  assert.ok(treeListing.includes('docs/design/arch.md'), 'docs/design/arch.md must NOT be deleted from HEAD');
  assert.equal(gitOut(dir, ['show', 'HEAD:docs/GOALS.md']), '# Original Goals');
  assert.equal(gitOut(dir, ['show', 'HEAD:docs/design/arch.md']), '# Original Arch');
  assert.equal(gitOut(dir, ['show', 'HEAD:src/app.ts']), 'export const v = 2;');

  // Operator working edit AND staged edit must BOTH still be preserved!
  assert.equal(readFileSync(join(dir, 'docs', 'GOALS.md'), 'utf8'), '# Operator Uncommitted Goal Edit\n');
  assert.equal(readFileSync(join(dir, 'docs', 'design', 'arch.md'), 'utf8'), '# Operator Staged Design Edit\n');
  assert.equal(gitOut(dir, ['show', ':docs/design/arch.md']), '# Operator Staged Design Edit');
  assert.equal(gitOut(dir, ['show', ':docs/GOALS.md']), '# Original Goals');

  // Also test commitAll with preserveHeadFor.
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 3;\n');
  const outcome2 = commitAll(dir, 'D02: update app again [done]', undefined, {
    preserveHeadFor: protectedPaths,
    runId: 'run-test-1',
  });
  assert.equal(outcome2.status, 'committed');
  assert.equal(gitOut(dir, ['show', 'HEAD:docs/GOALS.md']), '# Original Goals');
  assert.equal(gitOut(dir, ['show', 'HEAD:src/app.ts']), 'export const v = 3;');
  assert.equal(gitOut(dir, ['show', ':docs/design/arch.md']), '# Operator Staged Design Edit');
});

test('lock-first atomicReplaceIndexPreserving blocks concurrent git add, handles refresh exit 1, and preserves staged edits', () => {
  const dir = tempDir('symphony-index-lock-');
  gitRepo(dir);
  mkdirSync(join(dir, 'docs'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'GOALS.md'), '# V1\n');
  writeFileSync(join(dir, 'docs', 'notes.md'), '# N1\n');
  writeFileSync(join(dir, 'src', 'x.ts'), 'export const x = 1;\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'base']);

  // Unstaged working edit on GOALS.md (triggers exit 1 from `git update-index --unmerged --refresh`)
  // + staged edit on docs/notes.md.
  writeFileSync(join(dir, 'docs', 'GOALS.md'), '# Unstaged working edit\n');
  writeFileSync(join(dir, 'docs', 'notes.md'), '# Staged edit\n');
  execFileSync('git', ['-C', dir, 'add', 'docs/notes.md']);

  const headTree = gitOut(dir, ['rev-parse', 'HEAD^{tree}']);
  let concurrentBlocked = false;
  let sentinelContent = '';

  const res = atomicReplaceIndexPreserving(dir, headTree, ['docs/GOALS.md', 'docs/notes.md'], {
    runId: 'run-lock-test',
    onLockHeld: (lockPath) => {
      sentinelContent = readFileSync(lockPath, 'utf8');
      // Attempt concurrent `git add` while Symphony holds .git/index.lock — Git MUST reject it!
      try {
        execFileSync('git', ['-C', dir, 'add', 'docs/GOALS.md'], { stdio: 'pipe' });
      } catch {
        concurrentBlocked = true;
      }
    },
  });

  assert.equal(res.ok, true, `atomicReplaceIndexPreserving must succeed even when unstaged protected edits cause refresh exit 1 (error=${res.error ?? ''})`);
  assert.equal(concurrentBlocked, true, 'concurrent git add must fail while Symphony holds .git/index.lock');
  assert.match(sentinelContent, /^SYMPHONY_INDEX_LOCK v1 pid=\d+ run=run-lock-test\n?$/);
  assert.equal(existsSync(join(dir, '.git', 'index.lock')), false, 'index.lock must be cleaned up');
  assert.equal(gitOut(dir, ['show', ':docs/notes.md']), '# Staged edit', 'staged protected edit must survive index replacement');
  assert.equal(readFileSync(join(dir, 'docs', 'GOALS.md'), 'utf8'), '# Unstaged working edit\n');
});

test('reconcileStaleIndexLock recovers dead Symphony sentinel locks (including faultBeforeSwap leftovers) and fails closed on foreign/empty/DIRC/live locks', () => {
  const dir = tempDir('symphony-stale-lock-');
  gitRepo(dir);
  const lockPath = join(dir, '.git', 'index.lock');

  // 1. 0-byte foreign lock -> fail closed (exit 4)
  writeFileSync(lockPath, '');
  assert.throws(
    () => reconcileStaleIndexLock(dir, () => true),
    (e: unknown) => (e as { exitCode?: number }).exitCode === 4,
  );
  assert.equal(existsSync(lockPath), true, 'must never unlink 0-byte lock');

  // 2. Git DIRC binary lock -> fail closed (exit 4)
  writeFileSync(lockPath, Buffer.from('DIRC\x00\x00\x00\x02'));
  assert.throws(
    () => reconcileStaleIndexLock(dir, () => true),
    (e: unknown) => (e as { exitCode?: number }).exitCode === 4,
  );
  assert.equal(existsSync(lockPath), true, 'must never unlink DIRC lock');

  // 3. Live PID Symphony sentinel -> fail closed (exit 4)
  writeFileSync(lockPath, `SYMPHONY_INDEX_LOCK v1 pid=${process.pid} run=live-run\n`);
  assert.throws(
    () => reconcileStaleIndexLock(dir, () => true),
    (e: unknown) => (e as { exitCode?: number }).exitCode === 4,
  );
  assert.equal(existsSync(lockPath), true, 'must never unlink live PID lock');

  // 4. Dead PID Symphony sentinel + simulated leftover temp index -> recovered cleanly!
  writeFileSync(lockPath, `SYMPHONY_INDEX_LOCK v1 pid=999999 run=dead-run\n`);
  const leftoverTmp = join(dir, '.git', 'index.symphony-dead-run-999999-abc.tmp');
  writeFileSync(leftoverTmp, 'tmp');
  const rec = reconcileStaleIndexLock(dir, (runId) => runId === 'dead-run');
  assert.equal(rec.recovered, true);
  assert.equal(rec.runId, 'dead-run');
  assert.equal(existsSync(lockPath), false, 'dead Symphony sentinel lock must be removed');
  assert.equal(existsSync(leftoverTmp), false, 'leftover temp index for dead run must be cleaned up');

  // 5. Simulate faultBeforeSwap -> leaves live sentinel lock + sibling tmp file; live PID refuses recovery.
  const headTree = gitOut(dir, ['rev-parse', 'HEAD^{tree}']);
  const faulted = atomicReplaceIndexPreserving(dir, headTree, [], { runId: 'fault-run', faultBeforeSwap: true });
  assert.equal(faulted.ok, false);
  assert.equal(existsSync(lockPath), true);
  const tmpFiles = readdirSync(join(dir, '.git')).filter((n) => n.startsWith('index.symphony-fault-run-'));
  assert.equal(tmpFiles.length, 1);
  // Rewrite pid to dead pid to verify stale-lock recovery cleans both lock and tmp file.
  writeFileSync(lockPath, `SYMPHONY_INDEX_LOCK v1 pid=999998 run=fault-run\n`);
  const rec2 = reconcileStaleIndexLock(dir, (r) => r === 'fault-run');
  assert.equal(rec2.recovered, true);
  assert.equal(readdirSync(join(dir, '.git')).filter((n) => n.startsWith('index.symphony-fault-run-')).length, 0);
});

test('restoreCheckpoint with skipPaths aborts on drift unless allowProtectedDrift is set, and preserves working + staged protected edits', () => {
  const dir = tempDir('symphony-restore-prot-');
  gitRepo(dir);
  mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'GOALS.md'), '# Goals v1\n');
  writeFileSync(join(dir, 'docs', 'design', 'arch.md'), '# Arch v1\n');
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const a = 1;\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'base']);

  const protectedPaths = ['docs/GOALS.md', 'docs/design'];
  const branch = gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const preSnap = snapshotProtectedDocs(dir, protectedPaths);
  const preRef = createCheckpoint(dir, 'D01', 'pre', { preserveHeadFor: protectedPaths, captureIndex: true });
  assert.ok(preRef);

  // Agent modifies src/app.ts; operator edits GOALS.md (working) and docs/design/arch.md (staged).
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const a = 999;\n');
  writeFileSync(join(dir, 'docs', 'GOALS.md'), '# Goals v2 operator edit\n');
  writeFileSync(join(dir, 'docs', 'design', 'arch.md'), '# Arch v2 staged edit\n');
  execFileSync('git', ['-C', dir, 'add', 'docs/design/arch.md']);

  const saved = createCheckpoint(dir, 'D01', 'failed', { preserveHeadFor: protectedPaths });
  assert.ok(saved);

  // With allowProtectedDrift: false -> MUST abort restore!
  const blockedRestore = restoreCheckpoint(dir, preRef.ref, saved, branch, {
    skipPaths: protectedPaths,
    allowProtectedDrift: false,
    preProtectedSnapshot: preSnap,
    runId: 'run-r1',
  });
  assert.equal(blockedRestore, false, 'restore must abort when protected docs drifted and allowProtectedDrift is false');
  assert.equal(readFileSync(join(dir, 'src', 'app.ts'), 'utf8'), 'export const a = 999;\n');

  // With allowProtectedDrift: true (--replan) -> restores src/app.ts while preserving working AND staged protected edits!
  const replanRestore = restoreCheckpoint(dir, preRef.ref, saved, branch, {
    skipPaths: protectedPaths,
    allowProtectedDrift: true,
    preProtectedSnapshot: preSnap,
    runId: 'run-r1',
  });
  assert.equal(replanRestore, true, 'restore with allowProtectedDrift: true must succeed');
  assert.equal(readFileSync(join(dir, 'src', 'app.ts'), 'utf8').replace(/\r\n/g, '\n'), 'export const a = 1;\n', 'non-protected code must be restored');
  assert.equal(readFileSync(join(dir, 'docs', 'GOALS.md'), 'utf8').replace(/\r\n/g, '\n'), '# Goals v2 operator edit\n', 'working protected edit must be preserved');
  assert.equal(readFileSync(join(dir, 'docs', 'design', 'arch.md'), 'utf8').replace(/\r\n/g, '\n'), '# Arch v2 staged edit\n', 'staged protected edit must be preserved');
  assert.equal(gitOut(dir, ['show', ':docs/design/arch.md']), '# Arch v2 staged edit', 'staged protected index blob must be preserved');
});

// ── 4. SQLite Migration 4 & Mode Isolation ────────────────────────────────────
test('SQLite migrates cleanly from v3 to v4 and enforces mode_scope isolation & cross-mode dependency rejection', () => {
  const dir = tempDir('symphony-sql-m4-');
  const dbPath = join(dir, 'test.db');

  const store1 = openStore(dbPath);
  store1.close();
  assert.ok(LATEST_SCHEMA_VERSION >= 4);
  assert.ok(MIGRATIONS.some((m) => m.version === 4));

  const store = openMemoryStore();
  try {
    store.upsertTask({ id: 'T01', title: 'Roadmap task', modeScope: 'roadmap', origin: 'roadmap' });
    store.upsertTask({ id: 'D01', title: 'Dynamic task 1', modeScope: 'goals', origin: 'goal_gap', goalIds: ['G01'] });
    store.upsertTask({ id: 'D02', title: 'Dynamic task 2', modeScope: 'goals', origin: 'review_fix', goalIds: ['G01'] });

    assert.deepEqual(store.listTasks('default', { modeScope: 'roadmap' }).map((t) => t.id), ['T01']);
    assert.deepEqual(store.listTasks('default', { modeScope: 'goals' }).map((t) => t.id), ['D01', 'D02']);
    assert.equal(store.nextDynamicTaskId('default'), 'D03');

    // Cross-mode dependency must throw.
    assert.throws(
      () => store.setTaskDependencies('default', 'D01', ['T01']),
      /cross-mode/i,
    );

    // Pivot validation enforces modeScope & allowCrossTaskPivot.
    const pivotCrossMode = validatePivotProposal(store, 'default', {
      summary: 'bad cross mode',
      rationale: 'test',
      dependencies: [{ taskId: 'D01', dependsOn: ['T01'] }],
    }, { modeScope: 'roadmap' });
    assert.equal(pivotCrossMode.ok, false);

    const pivotGoalSibling = validatePivotProposal(store, 'default', {
      summary: 'bad sibling pivot in goals mode',
      rationale: 'test',
      reorder: ['D02'],
    }, { parentTaskId: 'D01', modeScope: 'goals', allowCrossTaskPivot: false });
    assert.equal(pivotGoalSibling.ok, false);
  } finally {
    store.close();
  }
});

// ── 5. Additive Verification Authority ────────────────────────────────────────
test('intermediate verification needs an explicit standard baseline and preserves document checks', () => {
  const config = { ...DEFAULTS, verify: { ...DEFAULTS.verify, infer: false, command: 'baseline', intermediateCommand: 'quick' } };
  const plan = resolveGoalVerifyPlan(config, '.');
  assert.equal(plan.intermediate?.command, 'quick');
  assert.deepEqual(plan.all.map(s => s.command), ['baseline']);
  assert.equal(resolveGoalVerifyPlan(config, '.', { goalsDoc: parseGoalsDoc(validGoalsMd()) }).intermediate, undefined);
  assert.equal(resolveGoalVerifyPlan({ ...config, execution: { ...config.execution, profile: 'trusted_local' } }, '.').intermediate, undefined);
  config.verify.command = '';
  assert.equal(resolveGoalVerifyPlan(config, '.').intermediate, undefined);
});

test('resolveGoalVerifyPlan is strictly additive and rejects unavailable profiles', () => {
  const cfg = {
    ...DEFAULTS,
    verify: {
      ...DEFAULTS.verify,
      command: `${JSON.stringify(process.execPath)} -e "console.log('global')"`,
      infer: false,
      profiles: {
        unit: `${JSON.stringify(process.execPath)} -e "console.log('unit')"`,
        lint: `${JSON.stringify(process.execPath)} -e "console.log('lint')"`,
      },
    },
  };
  const parsed = parseGoalsDoc(validGoalsMd());
  assert.throws(() => resolveGoalVerifyPlan(cfg, '.', { verifyProfiles: ['unknown_evil'] }), /unknown_evil/);
  const plan = resolveGoalVerifyPlan(cfg, tempDir('symphony-vplan-'), { goalsDoc: parsed, verifyProfiles: ['unit', 'lint'] });
  assert.equal(plan.baseline.length, 2); // global + GOALS.md front matter
  assert.equal(plan.profiles.length, 2); // only allowlisted unit + lint
  assert.equal(plan.all.length, 4);
  assert.equal(plan.all[0].source, 'config');
  assert.equal(plan.all[1].source, 'goals front matter');
  assert.equal(plan.all[2].source, 'verify.profiles');
  assert.equal(plan.all[3].source, 'verify.profiles');

  // hasDeterministicStopVerification checks baseline + blocking GOALS.md non-diff deterministic gates.
  const bareGoals = parseGoalsDoc(`# Goals\n\n## Goals\n\n### G01 [must] No gates\nDo thing.\n`);
  const noVerifyCfg = { ...DEFAULTS, verify: { ...DEFAULTS.verify, command: '', infer: false, profiles: {} } };
  const emptyPlan = resolveGoalVerifyPlan(noVerifyCfg, tempDir('symphony-noverify-'), { goalsDoc: bareGoals });
  assert.equal(hasDeterministicStopVerification(emptyPlan, bareGoals), false);
  assert.equal(hasDeterministicStopVerification(plan, bareGoals), true);
  assert.equal(hasDeterministicStopVerification(emptyPlan, parsed), true);

  // Regression Fix 5: A non-blocking verify gate must NOT count as deterministic stop verification!
  const nonBlockingOnly = parseGoalsDoc(`# Goals\n\n## Goals\n\n### G01 [must] Advisory check only\n\n\`\`\`symphony-acceptance\n{"version":2,"criteria":[{"id":"advisory","text":"advisory","blocking":false,"gates":[{"kind":"verify","command":${JSON.stringify(NODE_PASS)}}]}]}\n\`\`\`\n`);
  assert.equal(hasDeterministicStopVerification(emptyPlan, nonBlockingOnly), false);
});

test('resolveBaselineRef resolves HEAD and branch names to immutable SHAs and rejects invalid refs', () => {
  const dir = tempDir('symphony-baseline-ref-');
  gitRepo(dir);
  const head = gitOut(dir, ['rev-parse', 'HEAD']);
  const branch = gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);

  assert.equal(resolveBaselineRef(dir, 'HEAD'), head);
  assert.equal(resolveBaselineRef(dir, branch), head);
  assert.equal(resolveBaselineRef(dir, EMPTY_TREE_SHA), EMPTY_TREE_SHA);
  assert.equal(resolveBaselineRef(dir, 'not-a-valid-ref-xyz'), undefined);
  assert.equal(resolveBaselineRef(dir, '   '), undefined);
});

// ── 6. Live Gap Analysis 1:1 Bijection & Stop Validation ──────────────────────
test('parseAndValidateGapResponse enforces strict 1:1 goal bijection, forbids must=deferred, and rejects premature goals_met', () => {
  const parsed = parseGoalsDoc(validGoalsMd());
  const activeGoals = toGoalRows(parsed);
  const allowedVerifyProfiles = ['unit'];

  // Omitted goal -> rejected
  const omitted = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'do G01',
    goalStatuses: [
      { id: 'G01', status: 'unmet', evidence: 'none', remaining: 'all' },
      { id: 'G02', status: 'unmet', evidence: 'none', remaining: 'all' },
    ],
    gaps: [{ key: 'g1', goalIds: ['G01'], severity: 'high', summary: 'missing' }],
    nextTask: {
      title: 'Do G01',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'g1',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: ['unit'],
      suggestedChecks: [],
      selectionRationale: 'Unblocks core G01 milestone first.',
      alternativesDeferred: 'G02 and G03 depend on core module.',
      specMarkdown: '## Goal\nDo G01.\n## Scope\nImplement G01.\n## Done when\nTests pass.',
    },
    lookahead: [],
  }), { activeGoals, allowedVerifyProfiles });
  assert.equal(omitted.ok, false);
  assert.match(omitted.errors.join(' '), /G03/i);

  // Must goal marked deferred -> rejected
  const mustDeferred = parseAndValidateGapResponse(JSON.stringify({
    decision: 'goals_met',
    rationale: 'done',
    goalStatuses: [
      { id: 'G01', status: 'met', evidence: 'tests pass', remaining: '' },
      { id: 'G02', status: 'deferred', evidence: 'skipped', remaining: 'later' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [],
    lookahead: [],
  }), { activeGoals, allowedVerifyProfiles });
  assert.equal(mustDeferred.ok, false);
  assert.match(mustDeferred.errors.join(' '), /must.*deferred|G02/i);

  // goals_met with empty evidence -> rejected
  const noEvidence = parseAndValidateGapResponse(JSON.stringify({
    decision: 'goals_met',
    rationale: 'done',
    goalStatuses: [
      { id: 'G01', status: 'met', evidence: '  ', remaining: '' },
      { id: 'G02', status: 'met', evidence: 'verified', remaining: '' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [],
    lookahead: [],
  }), { activeGoals, allowedVerifyProfiles });
  assert.equal(noEvidence.ok, false);
  assert.match(noEvidence.errors.join(' '), /evidence/i);

  // Unknown verify profile -> rejected
  const badProfile = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'work',
    goalStatuses: [
      { id: 'G01', status: 'unmet', evidence: 'none', remaining: 'work' },
      { id: 'G02', status: 'unmet', evidence: 'none', remaining: 'work' },
      { id: 'G03', status: 'unmet', evidence: 'none', remaining: 'work' },
    ],
    gaps: [{ key: 'g1', goalIds: ['G01'], severity: 'high', summary: 'work' }],
    nextTask: {
      title: 'Work',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'g1',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: ['not_in_allowlist'],
      suggestedChecks: [],
      selectionRationale: 'Unblocks core G01 milestone first.',
      alternativesDeferred: 'G02 and G03 come after G01.',
      specMarkdown: '## Goal\nWork on G01.\n## Scope\nImplement G01.\n## Done when\nTests pass.',
    },
    lookahead: [],
  }), { activeGoals, allowedVerifyProfiles });
  assert.equal(badProfile.ok, false);
  assert.match(badProfile.errors.join(' '), /not_in_allowlist|profile/i);

  // Valid goals_met with optional G03 deferred -> accepted!
  const valid = parseAndValidateGapResponse(JSON.stringify({
    decision: 'goals_met',
    rationale: 'All must goals satisfied.',
    goalStatuses: [
      { id: 'G01', status: 'met', evidence: 'src/app.ts implemented and tested', remaining: '' },
      { id: 'G02', status: 'met', evidence: 'verified by unit tests', remaining: '' },
      { id: 'G03', status: 'deferred', evidence: 'optional polish deferred', remaining: 'nice to have' },
    ],
    gaps: [],
    lookahead: [],
  }), { activeGoals, allowedVerifyProfiles });
  assert.equal(valid.ok, true);
  assert.equal(valid.value?.decision, 'goals_met');
});

// ── 7. Durable Review Passes & Art-Pass Applicability ─────────────────────────
test('enqueuePostTaskReviewsInTx schedules code_review + art_pass durably and handles on_ui_touch skipping', () => {
  const store = openMemoryStore();
  try {
    store.createRun({ id: 'r1', pid: process.pid, mode: 'goals', status: 'running' });
    const parsed = parseGoalsDoc(validGoalsMd());
    const goalRows = toGoalRows(parsed);
    for (const g of parsed.goals) {
      store.upsertGoal({
        id: g.id,
        taskSet: 'default',
        priority: g.priority,
        tags: g.tags,
        title: g.title,
        description: g.description,
        sortOrder: g.sortOrder,
        contentHash: g.contentHash,
      });
    }

    const uiGlobs = DEFAULTS.goals.artPass.pathGlobs;
    // Backend-only files on G01 (no [art] tag) -> art_pass not applicable.
    assert.equal(isArtPassApplicable({ files: ['src/server.ts'], pathGlobs: uiGlobs, goals: goalRows, targetGoalIds: ['G01'] }), false);
    // UI file -> art_pass applicable!
    assert.equal(isArtPassApplicable({ files: ['src/components/Button.tsx'], pathGlobs: uiGlobs, goals: goalRows, targetGoalIds: ['G01'] }), true);
    // Goal with [art] tag -> art_pass applicable!
    assert.equal(isArtPassApplicable({ files: ['src/theme.ts'], pathGlobs: uiGlobs, goals: goalRows, targetGoalIds: ['G03'] }), true);

    const passes = store.transaction(() => enqueuePostTaskReviewsInTx({
      store,
      config: DEFAULTS,
      runId: 'r1',
      taskSet: 'default',
      cycleNum: 1,
      tasksCompletedCount: 1,
      sourceTaskId: 'D01',
      baseSha: 'base123',
      reviewedTreeSha: 'tree123',
      goalsSha256: parsed.sha256,
      designManifestSha256: 'design123',
      changedFiles: ['src/server.ts'],
      targetGoalIds: ['G01'],
      activeGoals: goalRows,
    }));

    assert.equal(passes.length, 2);
    const codeRev = passes.find((p) => p.pass_kind === 'code_review')!;
    const artPass = passes.find((p) => p.pass_kind === 'art_pass')!;
    assert.equal(codeRev.status, 'pending');
    assert.equal(artPass.status, 'skipped');
    assert.equal(artPass.verdict, 'skipped_not_applicable');

    // Completing code_review with zero findings satisfies findCompletedReviewPass!
    store.updateReviewPass(codeRev.id, { status: 'completed', verdict: 'clean', findings_new: 0, blocking_open_count: 0 });
    assert.ok(store.findCompletedReviewPass({
      reviewScope: 'task_diff', baseSha: 'base123',
      taskSet: 'default',
      passKind: 'code_review',
      reviewedTreeSha: 'tree123',
      goalsSha256: parsed.sha256,
      designManifestSha256: 'design123',
    }));
    assert.ok(store.findCompletedReviewPass({
      reviewScope: 'task_diff', baseSha: 'base123',
      taskSet: 'default',
      passKind: 'art_pass',
      reviewedTreeSha: 'tree123',
      goalsSha256: parsed.sha256,
      designManifestSha256: 'design123',
      allowSkipped: true,
    }));
  } finally {
    store.close();
  }
});

test('config.ts parses goals YAML section and design manifest hashes design docs deterministically', () => {
  const dir = tempDir('symphony-cfg-goals-');
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'design', 'arch.md'), '# Architecture\nDetails.\n');
  writeFileSync(join(dir, '.symphony', 'symphony.config.yaml'), `execution:
  mode: goals
verify:
  command: ${JSON.stringify(NODE_PASS)}
  infer: false
  profiles:
    unit: ${JSON.stringify(NODE_PASS)}
goals:
  maxCycles: 12
  preReviewMode: auto
  codeReview:
    enabled: true
    cadence: every_task
  artPass:
    enabled: true
    cadence: on_ui_touch
`);
  const paths = resolvePaths(dir);
  const loaded = loadConfig(paths);
  assert.equal(loaded.config.execution.mode, 'goals');
  assert.equal(loaded.config.goals.maxCycles, 12);
  assert.equal(loaded.config.verify.profiles.unit, NODE_PASS);

  const prot = resolveProtectedPaths(paths, loaded.config);
  assert.ok(prot.includes('docs/GOALS.md'));
  assert.ok(prot.includes('docs/design'));

  const m1 = buildDesignManifest(paths, loaded.config);
  assert.equal(m1.entries.length, 1);
  assert.equal(m1.entries[0].relPath, 'docs/design/arch.md');
  writeFileSync(join(dir, 'docs', 'design', 'arch.md'), '# Architecture\nUpdated details.\n');
  const m2 = buildDesignManifest(paths, loaded.config);
  assert.notEqual(m1.sha256, m2.sha256);
});

test('symphony.config.example.yaml loads cleanly via loadConfig with zero schema errors or warnings', () => {
  const repoRoot = join(import.meta.dirname, '..');
  const examplePath = join(repoRoot, 'symphony.config.example.yaml');
  assert.equal(existsSync(examplePath), true, 'symphony.config.example.yaml must exist');
  const loaded = loadConfig(resolvePaths(repoRoot), { configPath: examplePath });
  assert.equal(loaded.fileExists, true);
  assert.deepEqual(loaded.warnings, [], `unexpected warnings: ${loaded.warnings.join('; ')}`);
  assert.equal(loaded.config.execution.mode, 'roadmap');
  assert.equal(loaded.config.goals.plannerRole, 'author');
  assert.equal(loaded.config.goals.preReviewMode, 'auto');
  assert.equal(loaded.config.goals.codeReview.cadence, 'every_task');
  assert.equal(loaded.config.goals.artPass.cadence, 'on_ui_touch');
  assert.ok(loaded.config.goals.artPass.pathGlobs.length > 0);
  assert.equal(loaded.config.limits.maxSessionsPerRun, 0);
  assert.equal(loaded.config.limits.maxTokensPerRun, 0);
});

// ── 8. Regressions: P1 approval evidence hashing, P1 task quality/traceability, Rec #1 HITL blocking, Rec #2 convergence ──
test('P1 #1 regression: criterionEvidenceHash uses only the latest matching evaluation per gate and ignores historical/old-hash rows', () => {
  const criterion: AcceptanceCriterion = {
    id: 'release_gate',
    text: 'Tests pass and human signs off',
    blocking: true,
    gates: [
      { kind: 'verify', command: 'npm test' },
      { kind: 'human', approver: 'dan' },
    ],
  };
  const makeGate = (status: 'pass' | 'fail', goalsSha256: string, designManifestSha256: string): GateResult => ({
    criterionId: 'release_gate',
    gate: 'verify',
    status,
    revision: { tree: 'tree-abc' },
    evidence: [],
    evaluator: { kind: 'harness', version: 'acceptance-v1', configRevision: 'cfg' },
    createdAt: new Date().toISOString(),
    command: 'npm test',
    goalsSha256,
    designManifestSha256,
  });

  const currentSingle = [makeGate('pass', 'goals-v2', 'design-v2')];
  const repeatedWithHistory = [
    makeGate('fail', 'goals-v1', 'design-v1'),
    makeGate('fail', 'goals-v2', 'design-v2'),
    makeGate('pass', 'goals-v2', 'design-v2'),
    makeGate('pass', 'goals-v2', 'design-v2'),
  ];
  const reqHashes = { goalsSha256: 'goals-v2', designManifestSha256: 'design-v2' };

  assert.equal(
    criterionEvidenceHash(criterion, repeatedWithHistory, 'tree-abc', reqHashes),
    criterionEvidenceHash(criterion, currentSingle, 'tree-abc', reqHashes),
    'repeated stop evaluations and old requirement hashes must produce the exact same evidenceHash as a single current evaluation',
  );

  // If the latest evaluation for the current hashes changed to fail, the hash MUST change.
  const laterFailed = [...repeatedWithHistory, makeGate('fail', 'goals-v2', 'design-v2')];
  assert.notEqual(
    criterionEvidenceHash(criterion, laterFailed, 'tree-abc', reqHashes),
    criterionEvidenceHash(criterion, currentSingle, 'tree-abc', reqHashes),
  );
});

test('P1 #3 & Rec #1 regression: parseAndValidateGapResponse rejects 1-char specs, nonexistent findings, untraced gapKeys, and premature local blocks', () => {
  const parsed = parseGoalsDoc(validGoalsMd());
  const activeGoals = toGoalRows(parsed);
  const ctx = {
    activeGoals,
    allowedVerifyProfiles: ['unit'],
    openFindingKeys: new Set(['real-finding']),
  };
  const validSpec = '## Goal\nImplement core parser cleanly.\n\n## Scope\nCreate src/core.ts and unit tests.\n\n## Done when\nUnit tests pass and export works.';
  assert.deepEqual(validateTaskSpecMarkdown(validSpec), []);
  assert.ok(validateTaskSpecMarkdown('x').length === 3, 'one-character spec must fail all three required sections');

  // 1. One-character spec + nonexistent finding -> rejected!
  const tinyAndBadFinding = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'Attempt task',
    goalStatuses: [
      { id: 'G01', status: 'unmet', evidence: 'missing', remaining: 'all' },
      { id: 'G02', status: 'unmet', evidence: 'missing', remaining: 'all' },
      { id: 'G03', status: 'unmet', evidence: 'missing', remaining: 'all' },
    ],
    gaps: [{ key: 'g1', goalIds: ['G01'], severity: 'high', summary: 'missing' }],
    nextTask: {
      title: 'Bad task',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'g1',
      recommendedRole: 'workhorse',
      addressesFindings: ['nonexistent-finding'],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Attempting task on G01.',
      alternativesDeferred: 'G02 deferred for now.',
      specMarkdown: 'x',
    },
    lookahead: [],
  }), ctx);
  assert.equal(tinyAndBadFinding.ok, false);
  const errStr = tinyAndBadFinding.errors.join(' | ');
  assert.match(errStr, /## Goal/i);
  assert.match(errStr, /## Scope/i);
  assert.match(errStr, /## Done when/i);
  assert.match(errStr, /nonexistent-finding/i);

  // 2. Untraced gapKey (not present in gaps[]) -> rejected!
  const untracedGap = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'Do work',
    goalStatuses: [
      { id: 'G01', status: 'unmet', evidence: 'missing', remaining: 'all' },
      { id: 'G02', status: 'unmet', evidence: 'missing', remaining: 'all' },
      { id: 'G03', status: 'unmet', evidence: 'missing', remaining: 'all' },
    ],
    gaps: [{ key: 'real-gap', goalIds: ['G01'], severity: 'high', summary: 'missing' }],
    nextTask: {
      title: 'Untraced',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'invented-gap',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Attempting untraced task.',
      alternativesDeferred: 'G02 deferred for now.',
      specMarkdown: validSpec,
    },
    lookahead: [],
  }), ctx);
  assert.equal(untracedGap.ok, false);
  assert.match(untracedGap.errors.join(' '), /invented-gap.*gaps/i);

  // 3. Deliberate HITL blocking: blocking the whole run when G02 [must] is still actionable (unmet) without blockScope:"global" -> rejected!
  const lazyBlock = parseAndValidateGapResponse(JSON.stringify({
    decision: 'blocked',
    rationale: 'G01 needs an API key',
    goalStatuses: [
      { id: 'G01', status: 'blocked', evidence: 'missing key', remaining: 'need key' },
      { id: 'G02', status: 'unmet', evidence: 'not started yet', remaining: 'independent work' },
      { id: 'G03', status: 'unmet', evidence: 'optional', remaining: 'later' },
    ],
    gaps: [],
    lookahead: [],
    blockReason: 'G01 needs an API key',
  }), ctx);
  assert.equal(lazyBlock.ok, false);
  assert.match(lazyBlock.errors.join(' '), /G02.*actionable|blockScope/i);

  // 4. Local block + next_task for independent G02 -> accepted!
  const localContinue = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'G01 is locally blocked; continue independent G02',
    goalStatuses: [
      { id: 'G01', status: 'blocked', evidence: 'missing API key', remaining: 'awaiting human key' },
      { id: 'G02', status: 'unmet', evidence: 'independent work ready', remaining: 'build G02' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [{ key: 'g2-core', goalIds: ['G02'], severity: 'high', summary: 'build independent G02' }],
    nextTask: {
      title: 'Implement independent G02',
      origin: 'goal_gap',
      goalIds: ['G02'],
      gapKey: 'g2-core',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: ['unit'],
      suggestedChecks: [],
      selectionRationale: 'G02 is independent of blocked G01 and unblocks core milestone.',
      alternativesDeferred: 'G01 blocked on external secret; G03 is optional.',
      dependencies: [],
      specMarkdown: validSpec,
    },
    lookahead: [],
  }), ctx);
  assert.equal(localContinue.ok, true);

  // 5. Explicit global block with resumeInstructions -> accepted!
  const globalBlock = parseAndValidateGapResponse(JSON.stringify({
    decision: 'blocked',
    rationale: 'Build toolchain unavailable for all goals',
    goalStatuses: [
      { id: 'G01', status: 'blocked', evidence: 'missing SDK', remaining: 'install SDK' },
      { id: 'G02', status: 'unmet', evidence: 'also needs SDK', remaining: 'install SDK' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [],
    lookahead: [],
    blockScope: 'global',
    blockReason: 'Required native SDK is not installed on this host.',
    resumeInstructions: 'Install SDK v2 and re-run `symphony run`.',
  }), ctx);
  assert.equal(globalBlock.ok, true);

  // 6. P1 #2 regression: task targeting blocked G01 using a gap belonging exclusively to actionable G02 -> rejected!
  const mismatchedBlocked = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'Try working on G01 using G02 gap',
    goalStatuses: [
      { id: 'G01', status: 'blocked', evidence: 'waiting on external secret', remaining: 'need secret' },
      { id: 'G02', status: 'unmet', evidence: 'ready to build', remaining: 'implement G02' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [{ key: 'g2-gap', goalIds: ['G02'], severity: 'high', summary: 'G02 needs implementation' }],
    nextTask: {
      title: 'Misaligned task on blocked G01',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'g2-gap',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Claims to advance G01.',
      alternativesDeferred: 'G02 deferred.',
      specMarkdown: validSpec,
    },
    lookahead: [],
  }), ctx);
  assert.equal(mismatchedBlocked.ok, false);
  const mismatchErrs = mismatchedBlocked.errors.join(' | ');
  assert.match(mismatchErrs, /do not match gap "g2-gap"/i, 'must reject mismatched gap-to-goal association');
  assert.match(mismatchErrs, /exclusively blocked goal\(s\) \(G01\)/i, 'must reject task targeting exclusively blocked goals without actionable remediation');

  // 7. Task targeting exclusively blocked G01 even with its own gap (no actionable remediation) -> rejected!
  const blockedOnlyTask = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'Try working on blocked G01',
    goalStatuses: [
      { id: 'G01', status: 'blocked', evidence: 'waiting on human approval', remaining: 'need approval' },
      { id: 'G02', status: 'unmet', evidence: 'ready', remaining: 'build G02' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [{ key: 'g1-blocked', goalIds: ['G01'], severity: 'high', summary: 'blocked on human' }],
    nextTask: {
      title: 'Blocked G01 task',
      origin: 'goal_gap',
      goalIds: ['G01'],
      gapKey: 'g1-blocked',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Attempt G01.',
      alternativesDeferred: 'G02 deferred.',
      specMarkdown: validSpec,
    },
    lookahead: [],
  }), ctx);
  assert.equal(blockedOnlyTask.ok, false);
  assert.match(blockedOnlyTask.errors.join(' '), /exclusively blocked goal/i);

  // 8. Missing mandatory selectionRationale / alternativesDeferred -> rejected!
  const missingSelection = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'Build G02',
    goalStatuses: [
      { id: 'G01', status: 'met', evidence: 'done', remaining: '' },
      { id: 'G02', status: 'unmet', evidence: 'missing', remaining: 'build' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [{ key: 'g2-gap', goalIds: ['G02'], severity: 'high', summary: 'build G02' }],
    nextTask: {
      title: 'Build G02',
      origin: 'goal_gap',
      goalIds: ['G02'],
      gapKey: 'g2-gap',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      specMarkdown: validSpec,
    },
    lookahead: [],
  }), ctx);
  assert.equal(missingSelection.ok, false);
  assert.match(missingSelection.errors.join(' '), /selectionRationale/i);
  assert.match(missingSelection.errors.join(' '), /alternativesDeferred/i);

  // 9. Final correction #2 regression: origin "goal_gap" with empty goalIds + valid review finding MUST be rejected
  //    (cannot bypass blocked-goal checks or reset consecutiveReviewFixCycles)!
  const ctxWithKinds = {
    ...ctx,
    openFindingKinds: new Map<string, 'code_review' | 'art_pass'>([['real-finding', 'code_review']]),
  };
  const disguisedReviewFix = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'Fix review finding while claiming goal_gap',
    goalStatuses: [
      { id: 'G01', status: 'blocked', evidence: 'blocked', remaining: 'waiting' },
      { id: 'G02', status: 'met', evidence: 'done', remaining: '' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [{ key: 'real-finding', goalIds: [], severity: 'high', summary: 'review finding' }],
    nextTask: {
      title: 'Fix review finding disguised as goal_gap',
      origin: 'goal_gap',
      goalIds: [],
      gapKey: 'real-finding',
      recommendedRole: 'workhorse',
      addressesFindings: ['real-finding'],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Addresses open review finding.',
      alternativesDeferred: 'No other work available.',
      specMarkdown: validSpec,
    },
    lookahead: [],
  }), ctxWithKinds);
  assert.equal(disguisedReviewFix.ok, false);
  assert.match(disguisedReviewFix.errors.join(' '), /origin "goal_gap" must reference at least one active goalId/i);

  // 10. origin "goal_gap" targeting mix of [blocked, met] (zero actionable goals) -> rejected!
  const mixedNonActionable = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'Target blocked + met goals',
    goalStatuses: [
      { id: 'G01', status: 'blocked', evidence: 'blocked', remaining: 'waiting' },
      { id: 'G02', status: 'met', evidence: 'done', remaining: '' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [{ key: 'g-mix', goalIds: ['G01', 'G02'], severity: 'high', summary: 'non-actionable mix' }],
    nextTask: {
      title: 'Target non-actionable goals',
      origin: 'goal_gap',
      goalIds: ['G01', 'G02'],
      gapKey: 'g-mix',
      recommendedRole: 'workhorse',
      addressesFindings: [],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Claims to work on G01/G02.',
      alternativesDeferred: 'G03 deferred.',
      specMarkdown: validSpec,
    },
    lookahead: [],
  }), ctxWithKinds);
  assert.equal(mixedNonActionable.ok, false);
  assert.match(mixedNonActionable.errors.join(' '), /actionable \("unmet" or "partial"\)/i);

  // 11. Finding-only task with matching review origin ("code_review") -> accepted, while mismatched ("art_pass") -> rejected!
  const wrongReviewOrigin = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'Fix code_review finding with wrong origin',
    goalStatuses: [
      { id: 'G01', status: 'blocked', evidence: 'blocked', remaining: 'waiting' },
      { id: 'G02', status: 'met', evidence: 'done', remaining: '' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [{ key: 'real-finding', goalIds: [], severity: 'high', summary: 'review finding' }],
    nextTask: {
      title: 'Fix code review finding',
      origin: 'art_pass',
      goalIds: [],
      gapKey: 'real-finding',
      recommendedRole: 'art',
      addressesFindings: ['real-finding'],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Fix review finding.',
      alternativesDeferred: 'None.',
      specMarkdown: validSpec,
    },
    lookahead: [],
  }), ctxWithKinds);
  assert.equal(wrongReviewOrigin.ok, false);
  assert.match(wrongReviewOrigin.errors.join(' '), /must reference at least one open "art_pass" finding/i);

  const properReviewFix = parseAndValidateGapResponse(JSON.stringify({
    decision: 'next_task',
    rationale: 'Fix code_review finding with proper origin',
    goalStatuses: [
      { id: 'G01', status: 'blocked', evidence: 'blocked', remaining: 'waiting' },
      { id: 'G02', status: 'met', evidence: 'done', remaining: '' },
      { id: 'G03', status: 'deferred', evidence: 'optional', remaining: '' },
    ],
    gaps: [{ key: 'real-finding', goalIds: [], severity: 'high', summary: 'review finding' }],
    nextTask: {
      title: 'Fix code review finding',
      origin: 'code_review',
      goalIds: [],
      gapKey: 'real-finding',
      recommendedRole: 'workhorse',
      addressesFindings: ['real-finding'],
      verifyProfiles: [],
      suggestedChecks: [],
      selectionRationale: 'Fix open high code_review finding.',
      alternativesDeferred: 'G01 blocked, G02 met, G03 deferred.',
      specMarkdown: validSpec,
    },
    lookahead: [],
  }), ctxWithKinds);
  assert.equal(properReviewFix.ok, true);
});

test('Rec #2 regression: evaluateProgress detects regressions separately and prevents lateral swaps or state flip-flops from resetting stagnation', () => {
  const parsed = parseGoalsDoc(validGoalsMd());
  const rows = (statuses: Record<string, GoalRow['status']>) => toGoalRows(parsed).map((g) => ({ ...g, status: statuses[g.id] ?? g.status }));

  const v1 = computeProgressVector(rows({ G01: 'unmet', G02: 'met', G03: 'unmet' }), [], 1);
  // G01 improves (unmet -> partial) while mandatory G02 regresses (met -> partial): MUST NOT conceal regression!
  const vRegress = computeProgressVector(rows({ G01: 'partial', G02: 'partial', G03: 'unmet' }), [], 1);
  const evalReg = evaluateProgress(v1, vRegress, { targetGoalIds: ['G01'] });
  assert.equal(evalReg.improved, false, 'regression in mandatory G02 must not be concealed by improvement in G01');
  assert.equal(hasSemanticProgress(v1, vRegress), false);
  assert.deepEqual(evalReg.regressedGoals, [{ id: 'G02', from: 'met', to: 'partial' }]);

  // Flip-flopping back to a previously visited `(goalStatusVector, openBlockingKeySetHash)` state must NOT count as progress!
  const vA = computeProgressVector(rows({ G01: 'partial', G02: 'unmet', G03: 'unmet' }), [], 1);
  const vB = computeProgressVector(rows({ G01: 'unmet', G02: 'partial', G03: 'unmet' }), [], 1);
  const visited = new Set<string>([progressStateKey(vA), progressStateKey(vB)]);
  const evalFlip = evaluateProgress(vB, vA, { visitedStates: visited });
  assert.equal(evalFlip.revisitedState, true);
  assert.equal(evalFlip.improved, false, 'revisiting an earlier classification state must not reset stagnation');

  // Genuine net progress without regression or revisit -> improved: true!
  const vGood = computeProgressVector(rows({ G01: 'partial', G02: 'partial', G03: 'unmet' }), [], 1);
  const evalGood = evaluateProgress(vA, vGood, { targetGoalIds: ['G02'], visitedStates: visited });
  assert.equal(evalGood.improved, true);
  assert.equal(evalGood.targetImproved, true);
  assert.deepEqual(evalGood.regressedGoals, []);
});

test('review resolutions must reference unique open keys in the reviewed scope', async () => {
  const { reviewConflict } = await import('../src/goals/review.js');
  const open = [{ finding_key: 'bug', severity: 'critical' }] as any;
  const clean = { verdict: 'clean' as const, summary: 'checked', resolvedFindingKeys: ['bug'], newFindings: [] };
  assert.equal(reviewConflict(clean, open, 'high'), undefined);
  assert.match(reviewConflict(clean, [], 'high')!, /unknown/);
  assert.match(reviewConflict({ ...clean, resolvedFindingKeys: ['bug','bug'] }, open, 'high')!, /duplicate/);
  assert.match(reviewConflict({ ...clean, resolvedFindingKeys: [] }, open, 'high')!, /contradicts/);
});

test('approval changes with image bytes, evaluator version and protected design assets', () => {
  const criterion = { id: 'a', text: 'image', blocking: true, gates: [{ kind: 'visual-regression' }, { kind: 'human' }] } as AcceptanceCriterion;
  const hash = (sha256: string, path = 'a.png', version = 'v1') => criterionEvidenceHash(criterion, [{
    criterionId: 'a', gate: 'visual-regression', status: 'pass', revision: { tree: 't' },
    evaluator: { kind: 'harness', version, configRevision: 'c' }, createdAt: 'now',
    evidence: [{ kind: 'image', sha256, path }],
  }], 't');
  assert.notEqual(hash('a'), hash('b'));
  assert.equal(hash('a'), hash('a', 'alternate.png'));
  assert.notEqual(hash('a'), hash('a', 'a.png', 'v2'));
  const paths = resolvePaths(tempDir('binary-design-'));
  mkdirSync(paths.designDir, { recursive: true });
  const file = join(paths.designDir, 'target.png');
  writeFileSync(file, Buffer.from([255]));
  const first = buildDesignManifest(paths, DEFAULTS);
  writeFileSync(file, Buffer.from([254]));
  assert.notEqual(buildDesignManifest(paths, DEFAULTS).sha256, first.sha256);
});

test('art review checks the actual producer even after a role alias or CLI override', async () => {
  const { makeRunner } = await import('../src/ralph/executor.js');
  const store = openMemoryStore();
  try {
    store.createRun({ id: 'art', pid: process.pid, status: 'running', mode: 'goals' });
    store.upsertTask({ id: 'D01', title: 'art', modeScope: 'goals', status: 'done' });
    store.createSession({ id: 'artist', runId: 'art', taskId: 'D01', kind: 'execution', provider: 'fake', model: 'shared' });
    const config = structuredClone(DEFAULTS);
    config.models.art = { provider: 'fake', model: 'shared' };
    config.models.advisor = { role: 'art' };
    const ctx = { config, store, taskSet: 'default', modeScope: 'goals', env: {} };
    for (const taskId of ['D01', 'art_pass']) {
      const cli = taskId === 'art_pass' ? { model: 'shared' } : {};
      if (taskId === 'art_pass') config.models.advisor = { provider: 'fake', model: 'different' };
      const run = makeRunner({ ...ctx, cli } as Parameters<typeof makeRunner>[0]);
      const res = await run({ taskId, kind: 'art_pass', role: 'advisor', prompt: 'judge' });
      assert.equal(res.ok, false);
      assert.match(res.error!, /independent/);
    }
    assert.equal(store.listSessions().length, 1);
  } finally { store.close(); }
});

test('missing design reference is a usage error', () => {
  const config = structuredClone(DEFAULTS);
  config.goals.designDocs = ['missing.png'];
  assert.throws(() => buildDesignManifest(resolvePaths(tempDir('design-missing-')), config),
    (e: unknown) => e instanceof UsageError && e.exitCode === 4 && e.message.includes('missing.png'));
});

function reviewFixture() {
  const root = tempDir('review-check-');
  gitRepo(root);
  const store = openMemoryStore();
  store.createRun({ id: 'r', pid: process.pid, status: 'running' });
  const baseSha = gitOut(root, ['rev-parse', 'HEAD']);
  const base = { runId: 'r', cycleNum: 1, passKind: 'code_review' as const, goalsSha256: 'g',
    designManifestSha256: 'd', baseSha, reviewedTreeSha: baseSha, triggerReason: 'before_stop', reviewScope: 'holistic' as const };
  const opts = { root, store, config: DEFAULTS, goalsDoc: parseGoalsDoc(validGoalsMd()),
    designContext: '', protectedPaths: ['private.md'], commitTreeSha: baseSha, readOnlyEvidenceMode: true };
  return { opts, store, root, base };
}

test('a throwing review launch closes the pass as failed',async t=>{
  const {store,opts,base}=reviewFixture();
  t.after(()=>store.close());
  const pass=store.createReviewPass(base);
  await assert.rejects(executeReviewPass({...opts,pass,runSession:async()=>{throw Error('launch');}}),/launch/);
  assert.equal(store.getReviewPass(pass.id)?.status,'failed');
});

test('review conflict gets one correction and a fresh transactional consistency check', async () => {
  const { store, opts, base } = reviewFixture();
  try {
    const issue = { ...base, severity: 'low' as const, category: 'test', title: 'minor', detail: 'detail', recommendation: 'fix' };
    for (const scenario of ['recovered', 'persistent', 'changed']) {
      const pass = store.createReviewPass(base);
      store.upsertReviewFinding({ ...issue, reviewPassId: pass.id, findingKey: 'minor' });
      const prompts: string[] = [];
      const result = await executeReviewPass({ ...opts, pass, runSession: async req => {
        prompts.push(req.prompt);
        if (scenario === 'changed' && prompts.length === 2) {
          store.upsertReviewFinding({ ...issue, reviewPassId: pass.id, findingKey: 'new', severity: 'critical' });
        }
        return { ok: true, costUsd: 1, text: JSON.stringify({
          verdict: prompts.length === 2 && scenario !== 'persistent' ? 'minor_only' : 'clean', summary: 'checked',
        }) };
      } });
      assert.equal(prompts.length, 2);
      assert.match(prompts[1], /expected minor_only/);
      assert.equal(result.costUsd, 2);
      assert.equal(result.ok, scenario === 'recovered');
      assert.equal(result.pass.status, scenario === 'recovered' ? 'completed' : 'failed');
      if (scenario === 'changed') assert.match(result.error!, /expected needs_work/);
    }
  } finally { store.close(); }
});

test('oversized review diffs require repository access, a full manifest and explicit omitted paths', async () => {
  const { opts, base, root, store } = reviewFixture();
  try {
    writeFileSync(join(root, 'a.txt'), 'included\n');
    writeFileSync(join(root, 'b.txt'), 'x'.repeat(1_100_000));
    writeFileSync(join(root, 'private.md'), 'excluded');
    writeFileSync(join(root, 'z late.ts'), 'late regression');
    gitOut(root, ['add', '.']);
    const tree = gitOut(root, ['write-tree']);
    const prompts: string[] = [];
    for (const commitTreeSha of [tree, 'missing-ref']) {
      for (const readOnlyEvidenceMode of [true, false]) {
        const pass = store.createReviewPass({ ...base, reviewedTreeSha: commitTreeSha });
        const result = await executeReviewPass({ ...opts, pass, commitTreeSha, readOnlyEvidenceMode,
          runSession: async req => {
            prompts.push(req.prompt);
            return { ok: true, text: '{"verdict":"clean","summary":"checked all files"}' };
          } });
        assert.equal(result.ok, commitTreeSha === tree && !readOnlyEvidenceMode);
        if (!result.ok) {
          assert.equal(result.pass.status, 'failed');
          assert.match(result.error!, commitTreeSha === tree ? /50,000/ : /unavailable/);
        }
      }
    }
    assert.equal(prompts.length, 1);
    const [prompt] = prompts;
    assert.match(prompt, /manifest[\s\S]*a\.txt[\s\S]*partial.*b\.txt[\s\S]*omitted.*z late\.ts/i);
    assert.match(prompt, /inspect.*omitted/i);
    assert.match(prompt, /\+included/);
    assert.doesNotMatch(prompt, /private\.md|late regression/);
    assert.ok(prompt.length < 60_000);
  } finally { store.close(); }
});

test('task review uses the resolved reviewer access and preserves rename paths in the excerpt manifest', async () => {
  const { evidenceMode } = await import('../src/ralph/executor.js');
  const { prepareReviewDiff } = await import('../src/review-diff.js');
  const config = structuredClone(DEFAULTS);
  config.models.advisor = { provider: 'codex', model: 'test' };
  const overrides = { cli: { provider: 'fake' as const }, env: {} };
  assert.equal(evidenceMode(config, 'advisor', overrides), true);
  assert.equal(evidenceMode(config, 'advisor', { env: { SYMPHONY_PROVIDER: 'fake' } }), true);
  assert.equal(evidenceMode(config, 'advisor', { env: {} }), false);
  const root = tempDir('review-rename-');
  gitRepo(root);
  gitOut(root, ['config', 'diff.renames', 'true']);
  gitOut(root, ['mv', 'README.md', 'new name.md']);
  writeFileSync(join(root, 'a.txt'), 'x'.repeat(65_000));
  gitOut(root, ['add', '.']);
  const tree = gitOut(root, ['write-tree']);
  const review = (evidenceOnly: boolean) => prepareReviewDiff(root, 'HEAD', tree, [], 60_000, evidenceOnly);
  assert.equal(review(true).ok, false);
  const tools = review(false);
  assert.ok(tools.ok);
  assert.match(tools.diff, /README\.md.*new name\.md/);
  assert.match(tools.diff, /Showing 60000/);
  assert.deepEqual(prepareReviewDiff(root, tree, tree, [], 60_000, true), { ok: true, diff: '' });
});

test('blocker cannot be deferred and an independently disproved finding can reopen', async (t) => {
  const { store, opts, base } = reviewFixture();
  t.after(() => store.close());
  const pass = store.createReviewPass({ ...base, sourceTaskId: 'test-task' });
  const issue = {
    ...base,
    reviewPassId: pass.id,
    severity: 'high' as const,
    category: 'test',
    findingKey: 'guard',
    title: 'No guard',
    detail: 'missing',
    recommendation: 'fix',
  };
  store.upsertReviewFinding(issue);
  assert.equal(store.resolveReviewFinding('default', 'code_review', 'guard', null, 'wont_fix'), false);
  assert.equal(store.resolveReviewFinding('default', 'code_review', 'guard', null, 'withdrawn'), false);
  const { document } = await import('../src/advisor/evidence.js');
  const evidenceRefs = [document('goals', opts.goalsDoc.raw).ref];
  const answers = [
    { verdict: 'needs_work', summary: 'guard' },
    {
      version: 1,
      findingResponses: [{ findingId: 'guard', position: 'DISPUTE', reason: 'out of scope', evidenceRefs }],
    },
    {
      version: 1,
      dispositions: [{ findingId: 'guard', action: 'withdrawn', reason: 'verified excluded scope', evidenceRefs }],
      decision: { verdict: 'clean', summary: 'excluded', resolvedFindingKeys: ['guard'] },
    },
  ];
  const result = await executeReviewPass({
    ...opts,
    pass,
    runSession: async () => ({ ok: true, text: JSON.stringify(answers.shift()) }),
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.pass.findings_resolved, 0);
  assert.equal(store.listReviewFindings({})[0].status, 'withdrawn');
  store.upsertReviewFinding({ ...issue, reviewedTreeSha: 'another' });
  assert.equal(store.listReviewFindings({})[0].status, 'open');
  assert.equal(store.listReviewFindings({})[0].resolved_by_task_id, null);
});

test('art reconsideration preserves delivery, evidence locations, quality floor and inspection identity', async () => {
  const { hash, document } = await import('../src/advisor/evidence.js');
  for (const scenario of [
    'missing-ref',
    'low-score',
    'no-author-media',
    'pass',
    'upheld',
    'stale-ref',
    'downgrade',
  ]) {
    const { opts, store, base } = reviewFixture();
    try {
      const config = structuredClone(DEFAULTS);
      config.models.author = {
        provider: 'fake',
        model: scenario === 'no-author-media' ? 'fixture-text' : 'fixture-media',
      };
      config.models.advisor = { provider: 'fake', model: 'fixture-image' };
      config.goals.artPass.requiredModalities = ['image'];
      const pass = store.createReviewPass({ ...base, passKind: 'art_pass' });
      const bytes = Buffer.from('synthetic'),
        sha256 = hash('synthetic'),
        artifactId = 'capture';
      const attachment = {
        bytes,
        sha256,
        artifactId,
        modality: 'image' as const,
        mimeType: 'image/png',
        byteLength: bytes.length,
      };
      const artifact = { kind: 'artifact', id: artifactId, sha256, region: 'header' };
      const row = {
        artifactId,
        sha256,
        region: 'header',
        observation: 'unclear header label',
        dimension: 'clarity',
        score: 1,
      };
      const findingId = 'header-' + scenario;
      const original = {
        verdict: 'needs_work',
        summary: 'label illegible',
        observations: [row],
        newFindings: [
          {
            findingKey: findingId,
            severity: 'high',
            title: 'Low contrast',
            detail: 'text illegible',
            recommendation: 'adjust header',
          },
        ],
      };
      const author = {
        version: 1,
        findingResponses: [
          { findingId, position: 'DISPUTE', reason: 'inspect the label', evidenceRefs: [artifact] },
        ],
      };
      const refs =
        scenario === 'missing-ref'
          ? [document('goals', opts.goalsDoc.raw).ref]
          : scenario === 'stale-ref'
          ? [{ ...artifact, sha256: hash('other') }]
          : [artifact];
      const reviewer = {
        version: 1,
        dispositions: [
          {
            findingId,
            action: scenario === 'upheld' ? 'upheld' : 'withdrawn',
            reason: 'rechecked label',
            evidenceRefs: refs,
          },
        ],
        decision:
          scenario === 'upheld'
            ? original
            : {
                verdict: scenario === 'downgrade' ? 'minor_only' : 'clean',
                ...(scenario === 'downgrade'
                  ? { newFindings: [{ ...original.newFindings[0], severity: 'low' }] }
                  : {}),
                summary: 'rechecked',
                observations: [
                  { ...row, score: scenario === 'low-score' ? 1 : 2, observation: 'header label is legible' },
                ],
              },
      };
      let calls = 0;
      const result = await executeReviewPass({
        ...opts,
        config,
        pass,
        media: { delivery: [attachment], measures: [] },
        runSession: async (req) => {
          const id = scenario + ++calls;
          assert.deepEqual(req.attachments?.[0].bytes, bytes);
          store.createSession({
            id,
            runId: 'r',
            kind: req.kind,
            role: req.role,
            provider: 'fake',
            readOnly: true,
          });
          req.onRegistered?.(id);
          return {
            ok: true,
            sessionId: id,
            text: JSON.stringify(calls === 1 ? original : calls === 2 ? author : reviewer),
          };
        },
      });
      const inspected = store.db
        .prepare('SELECT session_id FROM media_inspections WHERE pass_id=?')
        .get(pass.id)?.session_id;
      const blocked = ['missing-ref', 'low-score', 'stale-ref', 'downgrade'].includes(scenario);
      assert.equal(result.ok, !blocked, scenario + ' ' + result.error);
      assert.equal(calls, blocked ? 4 : scenario === 'no-author-media' ? 1 : 3);
      assert.equal(inspected, blocked ? undefined : scenario + calls);
      if (!blocked) assert.equal(result.blockingOpenCount, scenario === 'pass' ? 0 : 1);
    } finally {
      store.close();
    }
  }
});

test('stale final review transaction returns pending without applying the withdrawal', async (t) => {
  const { opts, base, store } = reviewFixture();
  t.after(() => store.close());
  const pass = store.createReviewPass(base);
  const { document } = await import('../src/advisor/evidence.js');
  const evidenceRefs = [document('goals', opts.goalsDoc.raw).ref];
  const answers = [
    {
      verdict: 'needs_work',
      summary: 'blocker',
      newFindings: [
        { findingKey: 'f', severity: 'high', title: 'Required', detail: 'check', recommendation: 'change' },
      ],
    },
    { version: 1, findingResponses: [{ findingId: 'f', position: 'DISPUTE', reason: 'excluded', evidenceRefs }] },
    {
      version: 1,
      dispositions: [{ findingId: 'f', action: 'withdrawn', reason: 'confirmed', evidenceRefs }],
      decision: { verdict: 'clean', summary: 'checked' },
    },
  ];
  const tx = store.transaction.bind(store);
  let injected = false;
  store.transaction = (fn) => {
    if (!injected && store.db.prepare("SELECT 1 FROM advisor_disputes WHERE phase='ready'").get()) {
      injected = true;
      store.upsertReviewFinding({
        ...base,
        reviewPassId: pass.id,
        findingKey: 'race',
        severity: 'critical',
        title: 'new risk',
        category: 'risk',
        detail: 'race',
        recommendation: 'fix',
      });
    }
    return tx(fn);
  };
  const result = await executeReviewPass({
    ...opts,
    pass,
    runSession: async () => ({ ok: true, text: JSON.stringify(answers.shift()) }),
  });
  assert.ok(injected);
  assert.equal(result.ok, false);
  assert.equal(result.haltCategory, 'review_unavailable');
  assert.equal(result.pass.status, 'pending');
  assert.equal(store.listReviewFindings({ status: 'open' })[0].finding_key, 'race');
  assert.equal(store.listNotes({ category: 'adjudication' }).length, 0);
});
