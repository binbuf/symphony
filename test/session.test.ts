import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openRunSinks } from '../src/logger.js';
import { claudeProvider } from '../src/providers/claude.js';
import { antigravityProvider } from '../src/providers/antigravity.js';
import { startSession } from '../src/session.js';

const script = (lines: unknown[], exit = 0, stderr?: string, sleepMs = 0) => `
  const lines = ${JSON.stringify(lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))))};
  process.stdin.resume(); process.stdin.on('data', () => {});
  (async () => {
    for (const l of lines) { process.stdout.write(l + '\\n'); await new Promise(r => setTimeout(r, 5)); }
    ${stderr ? `process.stderr.write(${JSON.stringify(stderr)} + '\\n');` : ''}
    if (${sleepMs}) await new Promise(r => setTimeout(r, ${sleepMs}));
    process.exit(${exit});
  })();`;

function run(js: string, over: Partial<Parameters<typeof startSession>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'symphony-sess-'));
  const sinks = openRunSinks(dir, 'T01-test');
  const s = startSession({
    spec: { bin: process.execPath, args: ['-e', js], stdinPayload: 'prompt' },
    provider: claudeProvider, cwd: dir, timeoutMs: 20_000, idleTimeoutMs: 0, sinks,
    liveMaxChars: 100, logMaxChars: 1000, color: false, live: false, ...over,
  });
  return { s, sinks, dir };
}

test('agy step narration stays in the audit log, never substitutes for a terminal response', async () => {
  const step = (step_index: number, state: string, text_delta?: string) => ({
    event: 'step_update', step_update: { conversation_id: 's', step_type: 'agent_response', step_index, state, text_delta },
  });
  const answer = '{"verdict":"clean"}\n';
  const steps = [
    step(1, 'ACTIVE', 'Inspecting'), step(1, 'DONE', ' files\n'),
    step(3, 'DONE'), step(5, 'ACTIVE', answer.slice(0, 8)), step(5, 'DONE', answer.slice(8)),
    step(6, 'DONE'), step(6, 'DONE'),
  ];
  for (const complete of [true, false]) {
    const result = { event: 'result', result: { conversation_id: 's', status: 'SUCCESS', response: 'Inspecting files\n' + answer } };
    const { s, sinks } = run(script(complete ? [...steps, result] : steps), { provider: antigravityProvider });
    const out = await s.done;
    await sinks.close();
    assert.equal(out.allText, 'Inspecting files\n\n' + answer);
    assert.equal(out.sawResult, complete);
    assert.equal(out.result.ok, complete);
    if (complete) assert.equal(out.result.text, answer);
    else assert.equal(out.result.errorSubtype, 'missing_result');
    assert.match(readFileSync(sinks.logPath, 'utf8'), /Inspecting files/);
  }
});

test('normal session: events accumulate, result captured, files written', async () => {
  const { s, sinks } = run(script([
    { type: 'system', subtype: 'init', session_id: 'abc', model: 'm' },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'let me see' }, { type: 'text', text: 'working' }] } },
    'plain text line',
    { type: 'result', subtype: 'success', is_error: false, result: 'SYMPHONY_RESULT\nstatus: done\nsummary: s\nEND_SYMPHONY_RESULT', total_cost_usd: 0.25, session_id: 'abc' },
  ]));
  const out = await s.done;
  await sinks.close();
  assert.equal(out.exitCode, 0);
  assert.equal(out.sessionId, 'abc');
  assert.equal(out.model, 'm');
  assert.equal(out.costUsd, 0.25);
  assert.equal(out.sawResult, true);
  assert.equal(out.result.ok, true);
  assert.ok(out.result.text.includes('status: done'));
  assert.equal(out.allText, 'working');
  const log = readFileSync(sinks.logPath, 'utf8');
  assert.match(log, /^\d{2}:\d{2}:\d{2} \[think\] let me see$/m);
  assert.ok(log.includes('[think] let me see'));
  assert.ok(log.includes('[stdout] plain text line'));
  assert.ok(log.includes('[result] ok'));
  const jsonl = readFileSync(sinks.jsonlPath, 'utf8').trim().split('\n');
  assert.equal(jsonl.length, 4);
});

test('provider-reported token usage lands on the outcome and the rendered result line', async () => {
  const { s, sinks } = run(script([
    { type: 'system', subtype: 'init', session_id: 'abc' },
    { type: 'result', subtype: 'success', is_error: false, result: 'ok', usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 5, output_tokens: 30 } },
  ]));
  const out = await s.done;
  await sinks.close();
  assert.deepEqual(out.usage, { inputTokens: 100, cachedInputTokens: 25, outputTokens: 30 });
  assert.deepEqual(out.result.usage, { inputTokens: 100, cachedInputTokens: 25, outputTokens: 30 });
  assert.match(readFileSync(sinks.logPath, 'utf8'), /\[result\] ok \(100 in · 25 cached · 30 out\)/);
});

test('SpawnSpec.env reaches the child (the OpenCode MCP content channel)', async () => {
  const js = `
    process.stdin.resume(); process.stdin.on('data', () => {});
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: process.env.OPENCODE_CONFIG_CONTENT ?? 'MISSING' }) + '\\n');
    process.exit(0);`;
  const { s, sinks } = run(js, { spec: { bin: process.execPath, args: ['-e', js], stdinPayload: 'x', env: { OPENCODE_CONFIG_CONTENT: '{"mcp":{"alpha":{"enabled":false}}}' } } });
  const out = await s.done;
  await sinks.close();
  assert.equal(out.result.text, '{"mcp":{"alpha":{"enabled":false}}}');
});

test('exit without result → synthesized error result, stderr captured', async () => {
  const { s, sinks } = run(script([{ type: 'system', subtype: 'init', session_id: 'x' }], 2, 'Error: Not logged in'));
  const out = await s.done;
  await sinks.close();
  assert.equal(out.exitCode, 2);
  assert.equal(out.sawResult, false);
  assert.equal(out.result.ok, false);
  assert.equal(out.result.synthesized, true);
  assert.equal(out.result.errorSubtype, 'exit_2');
  assert.ok(out.stderrTail.includes('Not logged in'));
});

test('timeout kill terminates the entire child process tree before done resolves', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'symphony-sess-tree-'));
  const pidFile = join(dir, 'child.pid');
  const js = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    process.stdin.resume(); process.stdin.on('data', () => {});
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setInterval(() => {}, 1000);
  `;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
  const sinks = openRunSinks(dir, 'tree');
  const s = startSession({
    spec: { bin: process.execPath, args: ['-e', js], stdinPayload: 'prompt' },
    provider: claudeProvider, cwd: dir, timeoutMs: 20_000, idleTimeoutMs: 0, sinks,
    liveMaxChars: 100, logMaxChars: 1000, color: false, live: false,
  });
  const parentPid = s.pid;
  let childPid = 0;
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(existsSync(pidFile), 'child process started');
    childPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(childPid > 0);
    s.kill('timeout');
    const out = await s.done;
    await sinks.close();
    assert.equal(out.timedOut, true);
    assert.equal(out.shutdownError, undefined);
    assert.ok(parentPid);
    const stopDeadline = Date.now() + 3000;
    while ((alive(parentPid!) || alive(childPid)) && Date.now() < stopDeadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(alive(parentPid!), false, 'direct child must be dead');
    assert.equal(alive(childPid), false, 'descendant process must not survive a timeout kill');
  } finally {
    for (const pid of [parentPid, childPid]) {
      if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
    }
  }
});

test('idle timeout kills a silent child and flags stalled', async () => {
  const { s, sinks } = run(script([{ type: 'system', subtype: 'init', session_id: 'x' }], 0, undefined, 60_000), { idleTimeoutMs: 300 });
  const out = await s.done;
  await sinks.close();
  assert.equal(out.stalled, true);
  assert.equal(out.result.ok, false);
  assert.ok(out.signal === 'SIGTERM' || out.exitCode !== 0);
});

test('missing binary → spawnError, no hang', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'symphony-sess-'));
  const sinks = openRunSinks(dir, 'T01-nobin');
  const s = startSession({ spec: { bin: '/definitely/not/here', args: [] }, provider: claudeProvider, cwd: dir, timeoutMs: 5000, idleTimeoutMs: 0, sinks, liveMaxChars: 100, logMaxChars: 100, color: false, live: false });
  const out = await s.done;
  await sinks.close();
  assert.match(out.spawnError ?? '', /ENOENT/);
  assert.equal(out.result.ok, false);
});

test('synchronous spawn throw (ENAMETOOLONG) is contained as a spawnError, not a run-wide crash', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'symphony-sess-'));
  const sinks = openRunSinks(dir, 'T01-toolong');
  const s = startSession({ spec: { bin: process.execPath, args: ['-e', '0', 'x'.repeat(40_000)] }, provider: claudeProvider, cwd: dir, timeoutMs: 5000, idleTimeoutMs: 0, sinks, liveMaxChars: 100, logMaxChars: 100, color: false, live: false });
  const out = await s.done;
  await sinks.close();
  assert.match(out.spawnError ?? '', /ENAMETOOLONG/);
  assert.equal(out.result.ok, false);
  assert.equal(out.result.errorSubtype, 'spawn_error');
});

test('a deliberate quit kill interrupts the session and ends it promptly', async () => {
  const { s, sinks } = run(script([{ type: 'system', subtype: 'init', session_id: 'x' }], 0, undefined, 60_000));
  s.kill('quit');
  const out = await s.done;
  await sinks.close();
  assert.equal(out.interrupted, true);
  assert.equal(out.result.ok, false);
  assert.equal(out.result.errorSubtype, 'interrupted');
});

test('verify repair uses the repair deadline, independent of worker limits', async () => {
  const { DEFAULTS, resolveSession } = await import('../src/config.js');
  const cfg = structuredClone(DEFAULTS);
  assert.equal(resolveSession(cfg, { kind: 'verify_repair' }).spec.timeoutMin, 45);
  cfg.verify.repairTimeoutMin = 7;
  assert.equal(resolveSession(cfg, { kind: 'verify_repair' }).spec.timeoutMin, 7);
});
