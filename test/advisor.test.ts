import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AntigravityParser, antigravityProvider, modelEncodesEffort } from '../src/providers/antigravity.js';
import { claudeProvider } from '../src/providers/claude.js';
import { codexProvider } from '../src/providers/codex.js';
import { opencodeProvider } from '../src/providers/opencode.js';
import { assertAuxiliaryReadOnly, parseAuthorOutput, parseAdvisorOutput, runAdviseConvergence, runAdvisorPreReview, isConverged } from '../src/advisor/index.js';
import { DEFAULTS } from '../src/config.js';
import { UsageError } from '../src/util.js';

const baseOpts = {
  bin: 'x', prompt: 'hello', promptFile: 'p.txt', taskId: 'T01', attempt: 1, kind: 'execution' as const,
  autoApprove: true, extraArgs: [], cwd: '/tmp',
};

test('auxiliary sessions fail closed when a provider cannot enforce read-only', () => {
  const config = {
    ...DEFAULTS,
    models: { ...DEFAULTS.models, advisor: { provider: 'gemini' as const, model: 'gemini-test' } },
    advisor: { ...DEFAULTS.advisor, enabled: true },
  };
  assert.throws(() => assertAuxiliaryReadOnly(config), (e: unknown) => e instanceof UsageError && e.exitCode === 4 && /read-only/.test(e.message));
  const ok = { ...config, models: { ...config.models, advisor: { provider: 'codex' as const, model: 'gpt-6-astra' } } };
  assert.doesNotThrow(() => assertAuxiliaryReadOnly(ok));
});

test('configured extraArgs cannot weaken auxiliary read-only enforcement (fail closed)', () => {
  assert.throws(
    () => codexProvider.buildCommand({ ...baseOpts, readOnly: true, extraArgs: ['--dangerously-bypass-approvals-and-sandbox'] }),
    (e: unknown) => e instanceof UsageError && e.exitCode === 4 && /extraArgs/.test((e as Error).message),
  );
  assert.throws(
    () => codexProvider.buildCommand({ ...baseOpts, readOnly: true, extraArgs: ['--sandbox', 'danger-full-access'] }),
    (e: unknown) => e instanceof UsageError && e.exitCode === 4,
  );
  assert.throws(
    () => claudeProvider.buildCommand({ ...baseOpts, readOnly: true, extraArgs: ['--dangerously-skip-permissions'] }),
    (e: unknown) => e instanceof UsageError && e.exitCode === 4,
  );
  assert.throws(
    () => antigravityProvider.buildCommand({ ...baseOpts, readOnly: true, extraArgs: ['--dangerously-skip-permissions'] }),
    (e: unknown) => e instanceof UsageError && e.exitCode === 4,
  );
  assert.throws(
    () => opencodeProvider.buildCommand({ ...baseOpts, readOnly: true, extraArgs: ['--auto'] }),
    (e: unknown) => e instanceof UsageError && e.exitCode === 4,
  );
  // Preflight fails closed before any auxiliary session can launch with unsafe extraArgs.
  const config = {
    ...DEFAULTS,
    models: { ...DEFAULTS.models, advisor: { provider: 'codex' as const, model: 'gpt-6-astra' } },
    providers: { ...DEFAULTS.providers, codex: { bin: 'codex', extraArgs: ['--sandbox', 'danger-full-access'] } },
    advisor: { ...DEFAULTS.advisor, enabled: true },
  };
  assert.throws(() => assertAuxiliaryReadOnly(config), (e: unknown) => e instanceof UsageError && e.exitCode === 4 && /extraArgs/.test((e as Error).message));
  // Harmless extraArgs remain allowed.
  const harmless = codexProvider.buildCommand({ ...baseOpts, readOnly: true, extraArgs: ['--skip-git-repo-check'] });
  assert.ok(harmless.args.includes('--skip-git-repo-check'));
});

test('read-only provider commands enforce flags/config and never bypass sandbox', () => {
  const codex = codexProvider.buildCommand({ ...baseOpts, readOnly: true });
  assert.ok(codex.args.includes('--sandbox') && codex.args.includes('read-only'));
  assert.ok(codex.args.includes('--ask-for-approval') && codex.args.includes('never'));
  assert.ok(!codex.args.includes('--dangerously-bypass-approvals-and-sandbox'));

  const oc = opencodeProvider.buildCommand({ ...baseOpts, readOnly: true });
  assert.ok(!oc.args.includes('--auto'));
  assert.ok(oc.args.includes('--standalone'));
  const cfg = JSON.parse(oc.env?.OPENCODE_CONFIG_CONTENT ?? '{}');
  assert.equal(cfg.permission.edit, 'deny');
  assert.equal(cfg.permission.write, 'deny');
  assert.equal(cfg.permission.patch, 'deny');
  assert.equal(cfg.permission.bash, 'deny');

  const claude = claudeProvider.buildCommand({ ...baseOpts, readOnly: true });
  assert.ok(claude.args.includes('--disallowedTools'));
  assert.ok(claude.args.includes('Edit') && claude.args.includes('Bash'));
  assert.ok(!claude.args.includes('--dangerously-skip-permissions'));

  const agy = antigravityProvider.buildCommand({ ...baseOpts, readOnly: true, model: 'gemini-4-neon-high', variant: 'high' });
  assert.ok(!agy.args.includes('--dangerously-skip-permissions'));
  assert.ok(agy.args.includes('--sandbox'));
  assert.ok(!agy.args.includes('read-only'), 'agy --sandbox is boolean, not --sandbox read-only');
  assert.ok(agy.args.includes('--mode') && agy.args.includes('plan'));
  assert.equal(agy.args.includes('--workspace'), false);
  assert.equal(modelEncodesEffort('gemini-4-neon-high'), true);
  assert.equal(agy.args.includes('--effort'), false, 'effort-encoded model slug must not conflict with --effort');
  const agyPlain = antigravityProvider.buildCommand({ ...baseOpts, readOnly: false, model: 'gemini-4-neon', variant: 'high' });
  assert.ok(agyPlain.args.includes('--effort'));
  assert.ok(agyPlain.args.includes('--dangerously-skip-permissions'));
});

test('Antigravity adapter parses JSON events, usage and cost', () => {
  const parser = new AntigravityParser();
  const events = [
    ...parser.parse(JSON.stringify({ type: 'init', session_id: 'agy-1' })),
    ...parser.parse(JSON.stringify({ type: 'assistant', text: 'working' })),
    ...parser.parse(JSON.stringify({ type: 'tool_use', name: 'read', arguments: { path: 'a.ts' } })),
    ...parser.parse(JSON.stringify({ type: 'result', response: 'final answer', cost_usd: 0.12, usage: { input_tokens: 100, output_tokens: 20 } })),
  ];
  assert.equal(events.some((e) => e.kind === 'init' && e.sessionId === 'agy-1'), true);
  assert.equal(events.some((e) => e.kind === 'text' && e.text === 'working'), true);
  assert.equal(events.some((e) => e.kind === 'tool_use' && e.name === 'read'), true);
  const result = events.find((e) => e.kind === 'result');
  assert.ok(result && result.kind === 'result');
  assert.equal(result.text, 'final answer');
  assert.equal(result.costUsd, 0.12);
  assert.equal(result.usage?.inputTokens, 100);
  assert.equal(parser.hints().usage?.outputTokens, 20);
});

test('advise same-draft convergence requires mutual SATISFIED on the exact draft hash', async () => {
  assert.equal(isConverged({ draftSha256: 'h', authorStatus: 'SATISFIED', advisorStatus: 'SATISFIED', advisorReviewedSha: 'h' }), true);
  assert.equal(isConverged({ draftSha256: 'h2', authorStatus: 'SATISFIED', advisorStatus: 'SATISFIED', advisorReviewedSha: 'h' }), false);

  let calls = 0;
  const runner = async (req: { role: string }) => {
    calls++;
    if (req.role === 'advisor') return { ok: true, text: calls <= 2 ? 'More detail please\nADVISOR_STATUS: REVISE' : 'Approved\nADVISOR_STATUS: SATISFIED' };
    return { ok: true, text: `Draft v${Math.ceil(calls / 2)}\nAUTHOR_STATUS: SATISFIED` };
  };
  const res = await runAdviseConvergence({ config: DEFAULTS, runSession: runner, advise: { inputText: 'orig', inputLabel: 'x', maxRounds: 5 } });
  assert.equal(res.converged, true);
  assert.equal(res.rounds, 2);
  assert.equal(res.draft, 'Draft v1');

  // If the Author changes the draft after the Advisor's SATISFIED, the new hash needs re-confirmation.
  let n = 0;
  const changing = async (req: { role: string }) => {
    n++;
    if (req.role === 'advisor') {
      const text = n === 2 ? 'Satisfied with draft 1\nADVISOR_STATUS: SATISFIED' : 'Needs change\nADVISOR_STATUS: REVISE';
      return { ok: true, text };
    }
    // Author keeps producing a new draft hash each round.
    return { ok: true, text: `Draft hash ${n}\nAUTHOR_STATUS: SATISFIED` };
  };
  const res2 = await runAdviseConvergence({ config: DEFAULTS, runSession: changing, advise: { inputText: 'orig', inputLabel: 'x', maxRounds: 3 } });
  assert.equal(res2.converged, false);
});

test('advisor pre-review exhaustion reports exhausted and unavailable sessions fail visibly', async () => {
  const runner = async () => ({ ok: true, text: 'Needs work\nVERDICT: NEEDS_CHANGES\nAUTHOR_STATUS: SATISFIED' });
  const res = await runAdvisorPreReview({
    config: { ...DEFAULTS, advisor: { ...DEFAULTS.advisor, maxPreRounds: 2 } },
    runSession: runner,
    taskId: 'T01',
    taskSpec: 'spec',
    contextPack: 'ctx',
    goal: 'goal',
  });
  assert.equal(res.approved, false);
  assert.equal(res.exhausted, true);
  assert.equal(res.rounds, 2);

  const failed = await runAdvisorPreReview({
    config: DEFAULTS,
    runSession: async () => ({ ok: false, text: '', error: 'auth failed' }),
    taskId: 'T01', taskSpec: 'spec', contextPack: 'ctx', goal: 'goal',
  });
  assert.equal(failed.exhausted, true);
  assert.equal(failed.history.some((h) => !h.ok), true);
  assert.equal(parseAuthorOutput('Doc\nAUTHOR_STATUS: SATISFIED').status, 'SATISFIED');
  assert.equal(parseAdvisorOutput('ok\nADVISOR_STATUS: REVISE').status, 'REVISE');
});
