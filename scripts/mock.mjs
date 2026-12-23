/*
 * One-command mock run: build a throwaway project (roadmap + tasks + fake fixtures) and launch the
 * real CLI against it with the `fake` provider, so the daemon/TUI and Ralph lifecycle can be
 * exercised without an LLM.
 *
 *   npm run mock                 fresh project under <repo>/.mock, then run
 *   npm run mock -- --only T01   extra args are forwarded to `run`
 *   npm run mock -- --keep      reuse the existing .mock project
 *   npm run mock:clean           delete .mock
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const project = process.env.SYMPHONY_MOCK_DIR ? resolve(process.env.SYMPHONY_MOCK_DIR) : join(root, '.mock');
const argv = process.argv.slice(2);
const clean = argv.includes('--clean');
const keep = argv.includes('--keep');
const forward = argv.filter((a) => a !== '--clean' && a !== '--keep');
if (clean) { rmSync(project, { recursive: true, force: true }); console.log(`removed ${project}`); process.exit(0); }
if (!keep) rmSync(project, { recursive: true, force: true });

const docs = join(project, 'docs');
const tasks = join(docs, 'tasks');
const fixtures = join(project, '.symphony', 'fixtures');
mkdirSync(tasks, { recursive: true });
mkdirSync(join(docs, 'design', 'adr'), { recursive: true });
mkdirSync(fixtures, { recursive: true });

const plan = [
  ['T01', 'Mock: write a file'],
  ['T02', 'Mock: second task'],
];
writeFileSync(join(docs, 'ROADMAP.md'), [
  '# Mock roadmap', '', '## Phase 1', '',
  ...plan.map(([id, title]) => `- [ ] ${id} — ${title} → [tasks/${id.slice(1)}-mock.md](tasks/${id.slice(1)}-mock.md)`),
  '',
].join('\n'));
for (const [id, title] of plan) {
  writeFileSync(join(tasks, `${id.slice(1)}-mock.md`), `# ${id} — ${title}\n\n## Goal\nDemonstrate the harness with the fake provider.\n\n## Scope\n- write a file\n\n## Done when\n- the fake fixture reports done\n\n## Hand-off\n_(tbd)_\n`);
}
writeFileSync(join(docs, 'design', 'README.md'), '# Design\n\nMock design docs.\n');
writeFileSync(join(docs, 'design', 'adr', '0000-template.md'), '# ADR template\n');

const line = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const result = (text) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's', result: text });
const write = (path, content) => JSON.stringify({ type: 'fake_write', path, content });
const sleep = (ms) => JSON.stringify({ type: 'fake_sleep', ms });
const fixture = (name, lines) => writeFileSync(join(fixtures, name), `${lines.join('\n')}\n`);

for (const [id] of plan) {
  fixture(`${id}.ralph_start.jsonl`, [line(JSON.stringify({ recommendedRole: 'workhorse', brief: `Implement ${id}`, subtasks: [], sliceComplete: false })), result(JSON.stringify({ recommendedRole: 'workhorse', brief: `Implement ${id}`, subtasks: [], sliceComplete: false }))]);
  fixture(`${id}.execution.jsonl`, [line('Writing the mock file…'), write(`mock/${id}.txt`, id), sleep(600), line(`SYMPHONY_RESULT\nstatus: done\nsummary: ${id} completed\nEND_SYMPHONY_RESULT`), result(`SYMPHONY_RESULT\nstatus: done\nsummary: ${id} completed\nEND_SYMPHONY_RESULT`)]);
  fixture(`${id}.ralph_end.jsonl`, [line(JSON.stringify({ notes: [{ category: 'learning', title: `${id} fact`, content: `Recorded by ${id}` }], handoff: `${id} complete`, sliceComplete: true })), result(JSON.stringify({ notes: [{ category: 'learning', title: `${id} fact`, content: `Recorded by ${id}` }], handoff: `${id} complete`, sliceComplete: true }))]);
}

writeFileSync(join(project, '.symphony', 'symphony.config.yaml'), `models:
  workhorse: { provider: fake, model: mock }
  art: { provider: fake, model: mock }
  escalation: { provider: fake, model: mock }
  author: { provider: fake, model: mock }
  advisor: { provider: fake, model: mock }
advisor: { enabled: false }
watch: { enabled: false }
timeoutCheck: { enabled: false }
verify: { command: "true", infer: false }
`);

const git = (args) => spawnSync('git', ['-C', project, ...args], { stdio: 'ignore' });
git(['init', '-q']);
git(['config', 'user.email', 'mock@symphony']);
git(['config', 'user.name', 'symphony mock']);

const require = createRequire(import.meta.url);
let tsx;
try { tsx = pathToFileURL(require.resolve('tsx')).href; } catch { /* fall back to dist below */ }
const cli = tsx ? join(root, 'src', 'cli.ts') : join(root, 'dist', 'cli.js');
const nodeArgs = tsx ? ['--import', tsx, cli] : [cli];

console.log(`mock project: ${project}${keep ? ' (kept)' : ' (fresh)'}`);
console.log(`clean up with: npm run mock:clean`);
const child = spawn(process.execPath, [...nodeArgs, 'run', '--root', project, ...forward], {
  stdio: 'inherit',
  env: { ...process.env, SYMPHONY_FAKE_FIXTURES: fixtures },
});
child.on('exit', (code) => process.exit(code ?? 0));
