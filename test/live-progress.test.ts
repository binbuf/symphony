import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULTS, loadConfig, configToYaml, type LoggingConfig } from '../src/config.js';
import { main } from '../src/cli.js';
import { LiveProgress, clean } from '../src/monitors/live-progress.js';
import { readUsage } from '../src/monitors/usage.js';
import { resolvePaths } from '../src/paths.js';
import { openMemoryStore, openStore } from '../src/store/index.js';
import { runVerify } from '../src/verify.js';
import { tempDir, writeFakeProject } from './helpers.js';

function fixture(settings: Partial<LoggingConfig> = {}) {
  const store = openMemoryStore();
  store.createRun({ id: 'run', pid: process.pid, status: 'running' });
  const lines: string[] = [];
  const out = (s: string) => { lines.push(s); };
  const reporter = new LiveProgress({ ...DEFAULTS.logging, ...settings }, store,
    { info: out, warn: out, error: out, plain: out, banner: out }, 'run', 'default',
    async () => ({ cpu: 11, mib: 512, check: 'validate_surface' }));
  return { store, lines, reporter };
}

test('pass bursts collapse and suppressed activity cannot change the repeat guard',t=>{
  const {store,lines,reporter}=fixture();
  t.after(()=>store.close());
  let time=90000;
  t.mock.method(Date,'now',()=>time);
  const phase=reporter.begin('Checks',100000);
  phase.agent({kind:'tool_use',name:'read',hint:'one.ts'});
  time+=1000;
  phase.agent({kind:'tool_use',name:'read',hint:'two.ts'});
  time+=16000;
  phase.agent({kind:'tool_use',name:'read',hint:'one.ts'});
  assert.equal(lines.length,2);
  phase.chunk('stdout',Array.from({length:200},(_,i)=>'[passed] test'+i+'\n').join(''));
  phase.chunk('stderr','[failed] compile\n[blocked] hardware\n');
  phase.end('failed',true);
  assert.equal(lines.filter(l=>l.includes('passed test')).length,1);
  assert.match(lines.join(' '),/failed compile.*blocked hardware.*200 passed, 1 failed, 1 blocked/);
});

test('progress has validated defaults and survives config serialization', () => {
  const paths = resolvePaths(tempDir());
  const config = loadConfig(paths).config;
  assert.deepEqual(config.logging, DEFAULTS.logging);
  config.logging.heartbeatSeconds = 7;
  writeFileSync(join(paths.root, 'symphony.config.yaml'), configToYaml(config));
  assert.deepEqual(loadConfig(paths).config.logging, config.logging);
  for (const invalid of ['heartbeatSeconds: -1', 'level: noisy', 'secret: true']) {
    writeFileSync(join(paths.root, 'symphony.config.yaml'), 'logging: {' + invalid + '}');
    assert.throws(() => loadConfig(paths));
  }
});

test('a quiet verifier reports its child, elapsed time, resource use and possible stall without stopping', async () => {
  const { reporter, lines, store } = fixture();
  try {
    const phase = reporter.begin('Verifying tests', 600000, 'D02.1');
    phase.spawn(123);
    const now = Date.now();
    await reporter.tick(now + 59000);
    assert.equal(lines.length, 1);
    await reporter.tick(now + 61000);
    await reporter.tick(now + 122000);
    await reporter.tick(now + 370000);
    assert.match(lines[1], /D02.1.*Active.*elapsed.*left.*validate_surface.*CPU 11.0s.*512 MiB/);
    assert.match(lines[2], /Quiet/);
    assert.match(lines[3], /Possible stall/);
    assert.equal(store.getRun('run')?.status, 'running');
    phase.end('passed');
    reporter.finish('done');
    await reporter.tick(now + 800000);
    assert.equal(lines.at(-1), 'done');
    assert.deepEqual(store.listEvents({ runId: 'run', type: 'progress' }).map(e => e.message), lines);
  } finally { store.close(); }
});

test('summaries redact credentials, omit raw inputs, and handle split output and a final partial line', async () => {
  const { reporter, lines, store } = fixture();
  try {
    const phase = reporter.begin('Worker', 60000, 'T01');
    phase.agent({kind:'tool_use',name:'shell',hint:'"C:\\Program Files\\WindowsApps\\OpenAI…',
      input:{command:'"C:\\Program Files\\WindowsApps\\OpenAI\\pwsh.exe" -Command "python tools/verify.py --token private-value"'}});
    phase.agent({kind:'text',text:'private-value'});
    phase.chunk('stdout', '[pas');
    phase.chunk('stderr', 'private-value\n');
    phase.chunk('stdout', 'sed ] import private-value\n[blocked] device private-value');
    phase.end('passed');
    reporter.finish('error', 'API_KEY=private-value password="private-value with spaces" https://a/private-value', 'symphony start --retry');
    assert.match(lines.join('\n'), /Running checks verify.py/);
    assert.match(lines.join('\n'), /passed import/);
    assert.match(lines.join('\n'), /blocked device/);
    assert.doesNotMatch(lines.join('\n'), /private-value|with spaces/);
    assert.match(lines.at(-1)!, /--retry/);
    assert.doesNotMatch(clean('Authorization: Bearer supersecret\nuser token=other'), /supersecret|other|\n/);
  } finally { store.close(); }
});

test('logging switches suppress details independently of the actual verification result', async () => {
  const { reporter, lines, store } = fixture({ heartbeatSeconds: 0, streamVerification: false, showAgentActivity: false });
  try {
    const phase = reporter.begin('test', 10000);
    phase.agent({kind:'tool_use',name:'edit',hint:'secret.ts'});
    phase.chunk('stdout','[passed ] smoke\n');
    await reporter.tick(Date.now()+999999);
    phase.end('ok');
    assert.equal(lines.length, 2);
    const result = await runVerify(tempDir(), ['-e', 'console.log("preserved"); process.exit(7)'], 5000,
      undefined, { onOutput: () => { throw new Error('logger fault'); } });
    assert.equal(result.code, 7);
    assert.equal(result.output, 'preserved');
  } finally { store.close(); }
});

test('resource samples exclude other process trees on Windows and Unix', () => {
  assert.deepEqual(readUsage(9, '10 9 20000000 1048576 validate_surface\n9 4 10000000 1048576 -\n8 4 50000000 500000 -', true),
    { cpu: 3, mib: 2, check: 'validate_surface' });
  assert.equal(readUsage(9, '9 1 00:20 1000\n10 9 00:10 500\n99 1 01:00 1000', false)?.cpu, 30);
  assert.equal(readUsage(45, '99 1 00:05 1', false), undefined);
});

test('foreground daemon sends checkpoints, live checks and heartbeats to the log and attach feed', async () => {
  const root = tempDir();
  writeFakeProject(root, { extraConfig: 'logging: { heartbeatSeconds: 1, showResourceUsage: false }' });
  const paths = resolvePaths(root);
  writeFileSync(paths.config, readFileSync(paths.config,'utf8').replace('command: "node -e process.exit(0)"', 'command: "node verify.cjs"'));
  writeFileSync(join(root, 'verify.cjs'), 'console.log("[passed ] first private-value"); setTimeout(()=>console.log("[passed ] second"),2400)');
  assert.equal(await main(['run','--foreground','--root',root]), 0);
  const store = openStore(paths);
  try {
    const rows = store.listEvents({type:'progress'});
    const text = rows.map(e => e.message).join('\n');
    assert.match(text, /Working.*Do work/);
    assert.match(text, /first[\s\S]*elapsed[\s\S]*second/);
    assert.doesNotMatch(text, /private-value/);
    assert.match(text, /Completed.*Do work/);
    const file = readFileSync(paths.log, 'utf8');
    assert.match(file, /Verifying verify.cjs.*passed first/);
    assert.doesNotMatch(file, /private-value/);
  } finally { store.close(); }
});
