import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AntigravityParser, antigravityProvider, modelEncodesEffort } from '../src/providers/antigravity.js';
import { claudeProvider } from '../src/providers/claude.js';
import { codexProvider } from '../src/providers/codex.js';
import { opencodeProvider } from '../src/providers/opencode.js';
import { assertAuxiliaryReadOnly, parseAuthorOutput, parseAdvisorOutput, runAdviseConvergence, runAdvisorPreReview, isConverged } from '../src/advisor/index.js';
import { DEFAULTS } from '../src/config.js';
import { UsageError } from '../src/util.js';
import { controlJson, legacyLine, runControl, verdictOf } from '../src/control-response.js';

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
    () => antigravityProvider.buildCommand({ ...baseOpts, readOnly: true, extraArgs: ['--settings={"permissions":{"allow":["command(*)"]}}'] }),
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
  assert.deepEqual(agy.args.slice(0, 2), ['--output-format', 'stream-json']);
  assert.equal(agy.args[agy.args.length - 1], '-p=hello', 'agy 1.6.4 needs the prompt attached to -p=');
  assert.ok(!agy.args.includes('-p'), 'a bare -p would consume the following flag as its prompt');
  const settingsArg = agy.args.find((a) => a.startsWith('--settings='));
  assert.ok(settingsArg, 'read-only agy sessions grant headless tool permissions per session');
  const agySettings = JSON.parse(settingsArg!.slice('--settings='.length)) as { permissions?: { allow?: string[] } };
  assert.deepEqual(agySettings.permissions?.allow, ['command(*)', 'read_file(*)']);
  const agyPlain = antigravityProvider.buildCommand({ ...baseOpts, readOnly: false, model: 'gemini-4-neon', variant: 'high' });
  assert.deepEqual(agyPlain.args.slice(0, 2), ['--output-format', 'stream-json']);
  assert.ok(agyPlain.args.includes('--effort'));
  assert.ok(agyPlain.args.includes('--dangerously-skip-permissions'));
});

test('Antigravity uses only confirmed step boundaries and never extracts JSON from prose', () => {
  const answer = '{"verdict":"clean"}';
  function parse(steps: [string, string][], response: string) {
    const parser = new AntigravityParser();
    const messages = steps.flatMap(([state, text_delta], step_index) => parser.parse(JSON.stringify({
      event: 'step_update', step_update: { conversation_id: 's', step_type: 'agent_response', step_index, state, text_delta },
    })));
    const result = parser.parse(JSON.stringify({ event: 'result', result: { conversation_id: 's', status: 'SUCCESS', response } }))
      .find(e => e.kind === 'result')!;
    assert.deepEqual(messages.filter(e => e.kind === 'text').map(e => e.text),
      steps.filter(([state, text]) => state === 'DONE' && text.trim()).map(([, text]) => text));
    return result;
  }
  const mixed = 'Working\n' + answer;
  const steps: [string, string][] = [['DONE', 'Working\n'], ['DONE', answer]];
  assert.deepEqual(controlJson(parse(steps, mixed).text), { verdict: 'clean' });
  assert.equal(controlJson(parse([['DONE', mixed]], mixed).text), undefined);
  assert.equal(parse(steps, mixed + ' trailing').text, mixed + ' trailing');
  assert.equal(parse(steps, 'unseen ' + mixed).text, 'unseen ' + mixed);
  assert.equal(parse([], mixed).text, mixed);
  assert.equal(parse(steps, '').ok, false);
  for (const state of ['ACTIVE', 'FAILED', 'ERROR', 'CANCELLED']) {
    assert.equal(parse([['DONE', 'Working\n'], [state, answer]], mixed).text, mixed);
    assert.equal(parse([[state, answer]], answer).ok, false);
  }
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

test('Antigravity 1.6.4 single-document JSON result parses response, conversation id, turns and usage', () => {
  const parser = new AntigravityParser();
  const events = parser.parse(JSON.stringify({
    conversation_id: 'conv-1',
    status: 'SUCCESS',
    response: 'VERDICT: APPROVED\n',
    duration_seconds: 9.7617125,
    num_turns: 1,
    usage: { input_tokens: 15804, output_tokens: 556, thinking_tokens: 554, cache_read_tokens: 0, total_tokens: 16360 },
  }));
  assert.equal(events.some((e) => e.kind === 'init' && e.sessionId === 'conv-1'), true);
  const result = events.find((e) => e.kind === 'result');
  assert.ok(result && result.kind === 'result');
  assert.equal(result.ok, true);
  assert.equal(result.text, 'VERDICT: APPROVED\n');
  assert.equal(result.turns, 1);
  assert.equal(result.durationMs, 9762);
  assert.deepEqual(result.usage, { inputTokens: 15804, cachedInputTokens: 0, outputTokens: 556, reasoningTokens: 554, totalTokens: 16360 });

  // A headless run whose only tool call was soft-denied is not a successful result.
  const deniedParser = new AntigravityParser();
  const denied = deniedParser.parse(JSON.stringify({
    conversation_id: 'conv-2', status: 'SUCCESS', response: '', duration_seconds: 1, num_turns: 1,
    usage: { input_tokens: 10, output_tokens: 5 }, denied_actions: [{ action: 'command', display_name: 'Bash' }],
  }));
  const deniedResult = denied.find((e) => e.kind === 'result');
  assert.ok(deniedResult && deniedResult.kind === 'result');
  assert.equal(deniedResult.ok, false);
  assert.ok(deniedParser.hints().errorTexts.some((t) => /denied/.test(t)));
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
  const res = await runAdviseConvergence({ config: DEFAULTS, runSession: runner, advise: { fixtures:true, inputText: 'orig', inputLabel: 'x', maxRounds: 5 } });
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
  const res2 = await runAdviseConvergence({ config: DEFAULTS, runSession: changing, advise: { fixtures:true, inputText: 'orig', inputLabel: 'x', maxRounds: 3 } });
  assert.equal(res2.converged, false);
});

test('advisor pre-review exhaustion reports exhausted and unavailable sessions fail visibly', async () => {
  const runner = async ({ kind }: { kind: string }) => ({
    ok: true, text: kind === 'author_review' ? 'Draft\nAUTHOR_STATUS: SATISFIED' : 'Needs work\nVERDICT: NEEDS_CHANGES',
  });
  const res = await runAdvisorPreReview({
    fixtures:true,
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
    fixtures:true,
    config: DEFAULTS,
    runSession: async () => ({ ok: false, text: '', error: 'auth failed' }),
    taskId: 'T01', taskSpec: 'spec', contextPack: 'ctx', goal: 'goal',
  });
  assert.equal(failed.exhausted, true);
  assert.equal(failed.history.some((h) => !h.ok), true);
  assert.equal(parseAuthorOutput('Doc\nAUTHOR_STATUS: SATISFIED').status, 'SATISFIED');
  assert.equal(parseAdvisorOutput('ok\nADVISOR_STATUS: REVISE').status, 'REVISE');
});

test('advisor pre-review requires mutual SATISFIED + APPROVED on same draft hash and evaluates task selection', async () => {
  // 1. Author emits REVISE while Advisor emits APPROVED -> MUST NOT approve prematurely!
  let roundCalls = 0;
  let sawSelectionRubric = false;
  let sawSelectionContext = false;
  const mutualRunner = async (req: { kind: string; prompt: string }) => {
    roundCalls += 1;
    if (req.kind === 'author_review') {
      if (roundCalls === 1) {
        return { ok: true, text: 'Draft v1\nAUTHOR_STATUS: REVISE' };
      }
      // Round 2: Author makes a substantive revision and marks SATISFIED -> Advisor must re-approve the NEW hash!
      return { ok: true, text: 'Draft v2 with extra error handling\nAUTHOR_STATUS: SATISFIED' };
    }
    // advisor_pre
    if (/task selection/i.test(req.prompt)) sawSelectionRubric = true;
    if (/Why highest-value: unlocks G01/i.test(req.prompt)) sawSelectionContext = true;
    return { ok: true, text: 'Looks solid.\nVERDICT: APPROVED' };
  };
  const res = await runAdvisorPreReview({
    fixtures:true,
    config: { ...DEFAULTS, advisor: { ...DEFAULTS.advisor, maxPreRounds: 3 } },
    runSession: mutualRunner,
    taskId: 'D01',
    taskSpec: '## Goal\nShip core.\n## Scope\nsrc/core.ts\n## Done when\nTests pass.',
    contextPack: 'ctx',
    goal: 'Ship v1',
    mode: 'full',
    evaluateTaskSelection: true,
    selectionContext: 'Why highest-value: unlocks G01; alternatives deferred: polish',
  });
  assert.equal(res.approved, true);
  assert.equal(res.rounds, 2, 'must continue to round 2 when Author reported REVISE in round 1');
  assert.equal(res.plan, 'Draft v2 with extra error handling');
  assert.equal(res.history.filter((h) => h.role === 'advisor').length, 2, 'Advisor must re-confirm after substantive draft revision');
  assert.equal(sawSelectionRubric, true, 'Advisor prompt must explicitly evaluate task selection');
  assert.equal(sawSelectionContext, true, 'Advisor prompt must include task selection rationale');

  // 2. If Author stays REVISE until maxPreRounds, pre-review stays unapproved (exhausted) even if Advisor says APPROVED.
  const neverSatisfied = await runAdvisorPreReview({
    fixtures:true,
    config: { ...DEFAULTS, advisor: { ...DEFAULTS.advisor, maxPreRounds: 2 } },
    runSession: async (req) => ({
      ok: true,
      text: req.kind === 'author_review' ? 'Still drafting\nAUTHOR_STATUS: REVISE' : 'Fine\nVERDICT: APPROVED',
    }),
    taskId: 'D02',
    taskSpec: 'spec',
    contextPack: 'ctx',
    goal: 'goal',
    mode: 'full',
  });
  assert.equal(neverSatisfied.approved, false);
  assert.equal(neverSatisfied.exhausted, true);
  assert.equal(neverSatisfied.rounds, 2);

  // 3. P1 #3 regression: Round 2 Author prompt MUST contain the complete current draft, and a bare
  //    `AUTHOR_STATUS: SATISFIED` (empty draft, no CONFIRM_DRAFT_SHA) MUST NOT falsely establish alignment!
  const promptsSeen: string[] = [];
  let bareAuthorCalls = 0;
  const bareSatisfied = await runAdvisorPreReview({
    fixtures:true,
    config: { ...DEFAULTS, advisor: { ...DEFAULTS.advisor, maxPreRounds: 2 } },
    runSession: async (req) => {
      if (req.kind === 'author_review') {
        promptsSeen.push(req.prompt);
        bareAuthorCalls += 1;
        return bareAuthorCalls === 1
          ? { ok: true, text: 'Draft v1 complete plan\nAUTHOR_STATUS: REVISE' }
          : { ok: true, text: 'AUTHOR_STATUS: SATISFIED' }; // bare status without draft or CONFIRM_DRAFT_SHA!
      }
      return { ok: true, text: 'Approved.\nVERDICT: APPROVED' };
    },
    taskId: 'D03',
    taskSpec: 'spec',
    contextPack: 'ctx',
    goal: 'goal',
    mode: 'full',
  });
  assert.equal(promptsSeen.length, 3);
  assert.match(promptsSeen[1], /Current draft plan \(sha256 [a-f0-9]{64}\):\nDraft v1 complete plan/, 'Round 2 Author prompt must include the complete current draft');
  assert.equal(bareSatisfied.approved, false, 'bare AUTHOR_STATUS: SATISFIED without draft body or matching CONFIRM_DRAFT_SHA must NOT establish alignment');
  assert.equal(bareSatisfied.exhausted, true);

  // 4. Explicit CONFIRM_DRAFT_SHA matching the displayed current draft establishes alignment cleanly without losing plan text.
  let confirmCalls = 0;
  const confirmed = await runAdvisorPreReview({
    fixtures:true,
    config: { ...DEFAULTS, advisor: { ...DEFAULTS.advisor, maxPreRounds: 2 } },
    runSession: async (req) => {
      if (req.kind === 'author_review') {
        confirmCalls += 1;
        if (confirmCalls === 1) return { ok: true, text: 'Draft v1 complete plan\nAUTHOR_STATUS: REVISE' };
        const m = /Current draft plan \(sha256 ([a-f0-9]{64})\):/.exec(req.prompt);
        assert.ok(m, 'Round 2 Author prompt must expose complete draft digest');
        return { ok: true, text: `CONFIRM_DRAFT_SHA: ${m[1]}\nAUTHOR_STATUS: SATISFIED` };
      }
      return { ok: true, text: 'Approved.\nVERDICT: APPROVED' };
    },
    taskId: 'D04',
    taskSpec: 'spec',
    contextPack: 'ctx',
    goal: 'goal',
    mode: 'full',
  });
  assert.equal(confirmed.approved, true);
  assert.equal(confirmed.rounds, 2);
  assert.equal(confirmed.plan, 'Draft v1 complete plan', 'plan must remain intact when confirmed via CONFIRM_DRAFT_SHA');
});

test('control validation retains the original evidence and permits one correction only', async () => {
  for (const corrected of [true, false]) {
    const prompts: string[] = [];
    const result = await runControl(async req => {
      prompts.push(req.prompt);
      return { ok: true, text: corrected && prompts.length === 2 ? '{"verdict":"BLOCKED"}' : 'truncated' };
    }, { kind: 'goal_stop_audit', role: 'advisor', prompt: 'original evidence' },
    text => verdictOf(text, ['APPROVED', 'BLOCKED']) ? undefined : 'invalid');
    assert.equal(prompts.length, 2);
    assert.match(prompts[1], /original evidence[\s\S]*truncated/);
    assert.equal(result.ok, corrected);
  }
});

test('control JSON accepts only a single bare or whole-message fenced object', () => {
  const json = '{"verdict":"APPROVED"}';
  const fence = '```json\n' + json + '\n```';
  for (const text of [json, fence, '  ```\r\n' + json + '\r\n```  ']) {
    assert.equal(verdictOf(text, ['APPROVED'])?.verdict, 'APPROVED');
  }
  for (const text of ['42', 'null', '[]', '"yes"', 'intro\n' + fence, fence + '\noutro', fence + '\n' + fence,
    '```json\n{"verdict":"BLOCKED","ver\\u0064ict":"APPROVED"}\n```']) {
    assert.equal(controlJson(text), undefined);
  }
  for (const prefix of ['> VERDICT: BLOCKED', '  VERDICT: BLOCKED', '"VERDICT: BLOCKED"', '```\n{broken\n```']) {
    assert.equal(legacyLine(prefix + '\nVERDICT: APPROVED', 'VERDICT'), undefined);
  }
});

test('advise convergence preserves HTTP status and next action prose in drafts and critiques', async () => {
  const draft = '# Response\nHTTP status: 200\nNext action: keep monitoring';
  const critique = 'Check HTTP status: 200 and next action: monitor';
  const result = await runAdviseConvergence({
    config: DEFAULTS, advise: { fixtures:true, inputText: 'original', inputLabel: 'doc', maxRounds: 2 },
    runSession: async req => {
      if (req.role === 'advisor') return { ok: true, text: critique + '\n   ADVISOR_STATUS: SATISFIED' };
      assert.ok(req.prompt.includes(critique));
      return { ok: true, text: draft + '\n  AUTHOR_STATUS: SATISFIED' };
    },
  });
  assert.equal(result.converged, true);
  assert.equal(result.draft, draft);
  assert.equal(result.feedback, critique);
});

test('control correction bounds both previous output and echoed validation errors', async () => {
  const prompts: string[] = [];
  await runControl(async req => {
    prompts.push(req.prompt);
    return { ok: true, text: 'x'.repeat(100_000) + 'END_OF_PREVIOUS' };
  }, { kind: 'advisor_pre', role: 'advisor', prompt: 'contract' }, () => 'invalid ' + 'a'.repeat(100_000));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /contract[\s\S]*"truncated":true/);
  assert.doesNotMatch(prompts[1], /END_OF_PREVIOUS/);
  assert.ok(prompts[1].length < 16_000);
});
