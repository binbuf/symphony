import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../src/cli.js';
import { resolvePaths } from '../src/paths.js';
import { openStore } from '../src/store/index.js';
import { writeFakeConfig, writeFakeFixture, writeFakeProject, gitRepo, tempDir, writeRoadmapTask, writePilotProject } from './helpers.js';

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const stream = process.stdout as unknown as { write(chunk: string | Uint8Array): boolean };
  const original = stream.write.bind(process.stdout);
  stream.write = (chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return original(chunk as never);
  };
  try {
    const code = await fn();
    return { code, out: chunks.join('') };
  } finally {
    stream.write = original;
  }
}

test('findings ack dispatches through the CLI and clears only the displayed preference', async () => {
  const root = tempDir();
  gitRepo(root);
  writeFakeConfig(root);
  const store = openStore(resolvePaths(root));
  const note = store.addNote({ category: 'owner_review', title: 'finish', content: 'test preference', modeScope: 'goals', importance: 1 });
  store.close();
  const cli = (...args: string[]) => capture(() => main(['--root', root, ...args]));
  assert.match((await cli('goals')).out, /test preference/);
  const ack = await cli('findings', 'ack', 'post:' + note.id, '--by', 'test-owner');
  assert.equal(ack.code, 0);
  assert.match(ack.out, /acknowledged/);
  assert.doesNotMatch((await cli('goals')).out, /test preference/);
});

test('pilot CLI inspection is offline, execution stays locked and standard cannot reopen bound sets', async () => {
  const root = tempDir('pilot-cli-');
  writePilotProject(root);
  const paths = resolvePaths(root);
  const base = ['--root', root, '--set', 'pilot'];
  for (const args of [['doctor'], ['run', '--dry-run']]) {
    const r = await capture(() => main([...args, ...base]));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /trusted_local.*inspection only/i);
    assert.match(r.out, /private.*worktree/i);
  }
  const invalid = await capture(() => main(['doctor', '--root', root]));
  assert.equal(invalid.code, 4);
  assert.match(invalid.out, /--set/);
  const custom = join(root, 'custom.yaml');
  writeFileSync(custom, readFileSync(paths.rootConfig, 'utf8').replace('paths: {docs: plan}', 'docs: plan'));
  assert.equal((await capture(() => main(['doctor', ...base, '--config', custom]))).code, 0);
  writeFileSync(custom, readFileSync(custom, 'utf8').replace('docs: plan', 'docs: other, paths: {docs: plan}'));
  await assert.rejects(main(['doctor', ...base, '--config', custom]), /ambiguous.*docs/i);
  for (const flags of [['--mode', 'roadmap'], ['--baseline', 'HEAD'], ['--replan']]) {
    assert.equal((await capture(() => main(['run', '--dry-run', ...base, ...flags]))).code, 4);
  }
  await capture(() => main(['lint', ...base]));
  for (const args of [['start'], ['run', '--foreground'], ['__daemon', '--run-id', 'r'], ['reset', '--all'],
    ['approve', 'G01'], ['status'], ['clear-halt'], ['memory', 'notes']]) {
    await assert.rejects(main([...args, ...base]), /trusted_local.*inspection only/i);
  }
  assert.equal(existsSync(paths.symphony), false);
  const store = openStore(paths);
  try {
    store.addNote({ taskSet: 'pilot', category: 'learning', title: 'legacy', content: 'earlier work' });
    const reused = await capture(() => main(['doctor', ...base]));
    assert.equal(reused.code, 4);
    assert.match(reused.out, /nonempty.*pilot/i);
    store.prepareWorkspace({ id: 'a'.repeat(32), taskSet: 'bound', ownerRoot: root,
      commonGitDir: join(root, '.git'), workspacesDir: paths.workspacesDir, baseSha: 'b'.repeat(40) });
    writeFakeConfig(root, 'taskSets: [{name: bound}, {name: BOUND}]');
    const doctor = await capture(() => main(['doctor', '--root', root, '--set', 'BOUND']));
    assert.equal(doctor.code, 4);
    assert.match(doctor.out, /bound.*workspace/i);
    for (const flags of [['run', '--dry-run'], ['start'], ['reset', '--all'], ['accept', 'T01']]) {
      await assert.rejects(main([...flags, '--root', root, '--set', 'bound']), /bound.*workspace/i);
    }
    assert.equal(store.listRuns().length, 0);
  } finally { store.close(); }
});

test('memory CLI: add, FTS5 search, notes, decisions, export', async () => {
  const dir = tempDir('symphony-mem-');
  writeFakeConfig(dir);
  let r = await capture(() => main(['memory', 'add', '--category', 'learning', '--title', 'FTS5 triggers', '--content', 'Trigger synchronized search', '--tags', 'db,sqlite', '--importance', '3', '--task', 'T01', '--root', dir]));
  assert.equal(r.code, 0);
  r = await capture(() => main(['memory', 'search', 'synchronized', '--json', '--root', dir]));
  assert.equal(r.code, 0);
  const found = JSON.parse(r.out);
  assert.equal(found.notes.length, 1);
  assert.equal(found.notes[0].title, 'FTS5 triggers');

  const paths = resolvePaths(dir);
  const store = openStore(paths);
  store.addDecision({ kind: 'pivot', taskId: 'T02', summary: 'Reorder T02', rationale: 'Dependency discovered' });
  store.close();

  r = await capture(() => main(['memory', 'decisions', '--pivots', '--json', '--root', dir]));
  assert.equal(JSON.parse(r.out).length, 1);
  r = await capture(() => main(['memory', 'notes', '--task', 'T01', '--root', dir]));
  assert.match(r.out, /FTS5 triggers/);
  r = await capture(() => main(['memory', 'export', '--out', 'docs/SUMMARY.md', '--root', dir]));
  assert.equal(r.code, 0);
  assert.match(readFileSync(join(dir, 'docs', 'SUMMARY.md'), 'utf8'), /Reorder T02/);
});

test('symphony migrate converts v1 JSON config to YAML and seeds SQLite from state.json + progress notes', async () => {
  const dir = tempDir('symphony-mig-');
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  mkdirSync(join(dir, 'docs', 'progress'), { recursive: true });
  writeFileSync(join(dir, '.symphony', 'symphony.config.json'), JSON.stringify({
    provider: 'opencode',
    providers: { opencode: { bin: 'opencode', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', modelProvider: 'deepinfra', variant: 'high' } },
    jev: { enabled: true }, judge: { enabled: true }, autoApprove: true, timeoutMin: 120, maxTasksPerRun: 3,
  }));
  writeFileSync(join(dir, '.symphony', 'state.json'), JSON.stringify({ version: 1, tasks: { T01: { title: 'One', status: 'done', attempts: 1, summary: 'ok', logs: [] } } }));
  writeFileSync(join(dir, 'docs', 'progress', 'T01.md'), 'Learned migration fact');
  const r = await capture(() => main(['migrate', '--root', dir]));
  assert.equal(r.code, 0);
  assert.match(r.out, /jev/);
  const yaml = readFileSync(join(dir, '.symphony', 'symphony.config.yaml'), 'utf8');
  assert.match(yaml, /models:/);
  assert.match(yaml, /deepseek-ai\/DeepSeek-V4\.1-Flash-1214/);
  const store = openStore(resolvePaths(dir));
  assert.equal(store.getTask('T01')?.status, 'done');
  assert.equal(store.listNotes().some((n) => /Learned migration fact/.test(n.content)), true);
  store.close();
});

test('symphony advise writes --out only on same-draft mutual SATISFIED and exits 5 leaving --out untouched otherwise', async () => {
  // Converged case in the main-repo root config location, with no ROADMAP.md.
  const dir = tempDir('symphony-adv-');
  mkdirSync(join(dir, '.symphony', 'fixtures'), { recursive: true });
  writeFileSync(join(dir, 'symphony.config.yaml'), `models:
  workhorse: { provider: fake, model: test }
  art: { provider: fake, model: test }
  escalation: { provider: fake, model: test }
  author: { provider: fake, model: test }
  advisor: { provider: fake, model: test }
advisor: { enabled: true, maxPreRounds: 2, maxPostRejections: 1, timeoutMin: 5 }
watch: { enabled: false }
timeoutCheck: { enabled: false }
`);
  writeFileSync(join(dir, 'input.md'), '# Draft\n\nOld\n');
  writeFakeFixture(dir, 'advise.advise_cli.advisor.jsonl', 'Looks good.\nADVISOR_STATUS: SATISFIED');
  writeFakeFixture(dir, 'advise.advise_cli.author.jsonl', '# Draft\n\nImproved content\n\nAUTHOR_STATUS: SATISFIED');
  const ok = await capture(() => main(['advise', 'input.md', '--out', 'out.md', '--root', dir, '--max-rounds', '2', '--transcript', 'transcript.md']));
  assert.equal(ok.code, 0);
  assert.match(readFileSync(join(dir, 'out.md'), 'utf8'), /Improved content/);
  assert.match(readFileSync(join(dir, 'transcript.md'), 'utf8'), /Round 1/);

  // Unconverged case: advisor never agrees; --out stays absent and exit code is 5.
  const dir2 = tempDir('symphony-adv2-');
  mkdirSync(join(dir2, '.symphony', 'fixtures'), { recursive: true });
  writeFileSync(join(dir2, '.symphony', 'symphony.config.yaml'), `models:
  workhorse: { provider: fake, model: test }
  art: { provider: fake, model: test }
  escalation: { provider: fake, model: test }
  author: { provider: fake, model: test }
  advisor: { provider: fake, model: test }
advisor: { enabled: true, timeoutMin: 5 }
watch: { enabled: false }
timeoutCheck: { enabled: false }
`);
  writeFileSync(join(dir2, 'input.md'), '# Draft\n');
  writeFakeFixture(dir2, 'advise.advise_cli.advisor.jsonl', 'Still not good.\nADVISOR_STATUS: REVISE');
  writeFakeFixture(dir2, 'advise.advise_cli.author.jsonl', '# Draft v2\n\nAUTHOR_STATUS: SATISFIED');
  const bad = await capture(() => main(['advise', 'input.md', '--out', 'out.md', '--root', dir2, '--max-rounds', '2']));
  assert.equal(bad.code, 5);
  assert.equal(existsSync(join(dir2, 'out.md')), false);
  assert.match(bad.out, /unresolved-draft\.md/);
});

test('symphony run --foreground executes the Ralph lifecycle with fake fixtures and records SQLite memory', async () => {
  const dir = tempDir('symphony-run-');
  writeFakeProject(dir);
  const r = await capture(() => main(['run', '--foreground', '--root', dir]));
  assert.equal(r.code, 0);
  const store = openStore(resolvePaths(dir));
  try {
    assert.equal(store.listTasks()[0].status, 'done');
    assert.equal(store.listNotes().some((n) => n.title === 'Learned'), true);
    assert.equal(store.listSessions().map((s) => s.kind).join(','), 'ralph_start,execution,ralph_end');
    assert.equal(store.latestRun()?.status, 'done');
  } finally {
    store.close();
  }
});

test('run --foreground returns exit 2 for blocked pre-review and exit 3 when advisor is unavailable', async () => {
  const dir = tempDir('symphony-block-');
  writeFakeProject(dir, { extraConfig: '' });
  // Rewrite config to enable advisor pre-review; author/advisor fixtures disagree.
  writeFileSync(join(dir, '.symphony', 'symphony.config.yaml'), `models:
  workhorse: { provider: fake, model: test }
  art: { provider: fake, model: test }
  escalation: { provider: fake, model: test }
  author: { provider: fake, model: test }
  advisor: { provider: fake, model: test }
advisor: { enabled: true, preReview: true, postReview: false, maxPreRounds: 1, onPreExhausted: block, timeoutMin: 5 }
watch: { enabled: false }
timeoutCheck: { enabled: false }
verify: { command: "true", infer: false }
`);
  writeFakeFixture(dir, 'T01.author_review.jsonl', 'Plan\nAUTHOR_STATUS: SATISFIED');
  writeFakeFixture(dir, 'T01.advisor_pre.jsonl', 'No\nVERDICT: NEEDS_CHANGES');
  let r = await capture(() => main(['run', '--foreground', '--root', dir]));
  assert.equal(r.code, 2);
  let store = openStore(resolvePaths(dir));
  assert.equal(store.listTasks()[0].status, 'blocked');
  store.close();

  const dir2 = tempDir('symphony-halt-');
  writeFakeProject(dir2);
  writeFileSync(join(dir2, '.symphony', 'symphony.config.yaml'), `models:
  workhorse: { provider: fake, model: test }
  art: { provider: fake, model: test }
  escalation: { provider: fake, model: test }
  author: { provider: codex, model: gpt-6-astra }
  advisor: { provider: codex, model: gpt-6-astra }
providers:
  codex: { bin: codex-missing-binary, extraArgs: [] }
advisor: { enabled: true, preReview: true, postReview: false, maxPreRounds: 1, timeoutMin: 5 }
watch: { enabled: false }
timeoutCheck: { enabled: false }
retry: { maxAttempts: 1 }
verify: { command: "true", infer: false }
`);
  r = await capture(() => main(['run', '--foreground', '--root', dir2]));
  assert.equal(r.code, 3);
  store = openStore(resolvePaths(dir2));
  assert.equal(store.latestRun()?.halt_category, 'advisor_unavailable');
  store.close();
});

test('symphony init scaffolds v2 docs and YAML config; doctor fails closed for unreadable auxiliary providers', async () => {
  const dir = tempDir('symphony-init-');
  let r = await capture(() => main(['init', '--root', dir]));
  assert.equal(r.code, 0);
  assert.ok(existsSync(join(dir, 'docs', 'ROADMAP.md')));
  assert.ok(existsSync(join(dir, 'docs', 'tasks', 'TEMPLATE.md')));
  assert.ok(existsSync(join(dir, '.symphony', 'symphony.config.yaml')));
  assert.equal(existsSync(join(dir, 'docs', 'PROGRESS.md')), false);

  const dir2 = tempDir('symphony-doc-');
  gitRepo(dir2);
  writeRoadmapTask(dir2);
  mkdirSync(join(dir2, '.symphony'), { recursive: true });
  writeFileSync(join(dir2, '.symphony', 'symphony.config.yaml'), `models:
  workhorse: { provider: fake, model: test }
  art: { provider: fake, model: test }
  escalation: { provider: fake, model: test }
  author: { provider: fake, model: test }
  advisor: { provider: gemini, model: gemini-test }
advisor: { enabled: true }
watch: { enabled: false }
timeoutCheck: { enabled: false }
`);
  r = await capture(() => main(['doctor', '--root', dir2]));
  assert.equal(r.code, 4);
  assert.match(r.out, /read-only/);
});

test('advise CLI rejects aliases and keeps confirmed bytes and exhausted output intact', async () => {
  const dir = tempDir('advise-bytes-');
  writeFakeConfig(dir);
  const { sha256 } = await import('../src/advisor/index.js');
  const input = 'Original\r\n> VERDICT: CHANGES  ';
  writeFileSync(join(dir, 'input.md'), input);
  const draftSha256 = sha256(input);
  writeFakeFixture(
    dir,
    'advise.advise_cli.advisor.jsonl',
    JSON.stringify({
      version: 1,
      verdict: 'APPROVED',
      draftSha256,
      feedback: 'ok',
      findings: [],
      dispositions: [],
    }),
  );
  writeFakeFixture(
    dir,
    'advise.advise_cli.author.jsonl',
    JSON.stringify({ version: 1, draftCommitment: 'CONFIRM', draftSha256, findingResponses: [] }),
  );
  const args = ['advise', 'input.md', '--root', dir, '--out', 'out.md'];
  assert.equal((await capture(() => main(args))).code, 0);
  assert.equal(readFileSync(join(dir, 'out.md'), 'utf8'), input);
  await assert.rejects(() => main([...args, '--transcript', './out.md']), { exitCode: 4 });
  writeFakeFixture(dir, 'advise.advise_cli.author.jsonl', 'AUTHOR_STATUS: SATISFIED');
  assert.equal((await capture(() => main(args))).code, 3);
  assert.equal(readFileSync(join(dir, 'out.md'), 'utf8'), input);
});
