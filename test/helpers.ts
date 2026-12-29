import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function tempDir(prefix = 'symphony-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function gitRepo(dir: string): void {
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
  writeFileSync(join(dir, 'README.md'), '# test repo\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', 'init']);
}

export function writePilotProject(dir: string): void {
  mkdirSync(join(dir, 'plan'), { recursive: true });
  writeFileSync(join(dir, 'plan', 'GOALS.md'), '# Goals\n\n## Goals\n\n### G01 [must] Import CSV\nPersist transactions.\n');
  writeFileSync(join(dir, 'symphony.config.yaml'), `models:
  workhorse: {provider: fake, model: test}
  art: {role: workhorse}
  escalation: {role: workhorse}
  author: {role: workhorse}
  advisor: {role: workhorse}
taskSets: [{name: pilot, mode: goals, paths: {docs: plan}}]
execution: {profile: trusted_local}
git: {checkpointMode: ref}
verify: {command: "node --test"}
flex: {maxWaitMin: 3}
limits: {maxSessionsPerRun: 9, maxMinutesPerRun: 60, maxCostUsdPerRun: 5}
`);
  gitRepo(dir);
}

export function writeFakeConfig(dir: string, extra = ''): void {
  mkdirSync(join(dir, '.symphony'), { recursive: true });
  writeFileSync(join(dir, '.symphony', 'symphony.config.yaml'), `models:
  workhorse: { provider: fake, model: test }
  art: { provider: fake, model: test }
  escalation: { provider: fake, model: test }
  author: { provider: fake, model: test }
  advisor: { provider: fake, model: test }
advisor: { enabled: false }
watch: { enabled: false }
timeoutCheck: { enabled: false }
verify: { command: "node -e process.exit(0)", infer: false }
${extra}`);
}

export function writeFakeFixture(dir: string, name: string, text: string): void {
  mkdirSync(join(dir, '.symphony', 'fixtures'), { recursive: true });
  const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text });
  writeFileSync(join(dir, '.symphony', 'fixtures', name), `${line}\n${result}\n`);
}

export function writeRoadmapTask(dir: string, id = 'T01', title = 'Do work', body = '# Task\n\n## Goal\nDo work\n\n## Scope\n- [ ] thing\n\n## Done when\n- [ ] pass\n\n## Hand-off\n'): void {
  const n = id.replace(/^T/, '');
  mkdirSync(join(dir, 'docs', 'tasks'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'ROADMAP.md'), `# Roadmap\n\n## Phase 1\n\n- [ ] ${id} — ${title} → [tasks/${n}-task.md](tasks/${n}-task.md)\n`);
  writeFileSync(join(dir, 'docs', 'tasks', `${n}-task.md`), body);
}

/** Create a cross-platform fake provider CLI executable that runs a node script. */
export function makeFakeBin(dir: string, name: string, jsSource: string): string {
  const script = join(dir, `${name}-impl.cjs`);
  writeFileSync(script, jsSource);
  if (process.platform === 'win32') {
    const cmd = join(dir, `${name}.cmd`);
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const sh = join(dir, name);
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(sh, 0o755);
  return sh;
}

export function writeFakeProject(dir: string, opts: { extraConfig?: string; taskBody?: string; fixtures?: Record<string, string> } = {}): void {
  gitRepo(dir);
  writeRoadmapTask(dir, 'T01', 'Do work', opts.taskBody);
  writeFakeConfig(dir, opts.extraConfig ?? '');
  const fixtures = opts.fixtures ?? {
    'T01.ralph_start.jsonl': JSON.stringify({ recommendedRole: 'workhorse', brief: 'Do the work', subtasks: [], sliceComplete: false }),
    'T01.execution.jsonl': 'Done.\nSYMPHONY_RESULT\nstatus: done\nsummary: implemented\nEND_SYMPHONY_RESULT',
    'T01.ralph_end.jsonl': JSON.stringify({ notes: [{ category: 'learning', title: 'Learned', content: 'Useful fact' }], handoff: 'Done', sliceComplete: true }),
  };
  for (const [name, text] of Object.entries(fixtures)) writeFakeFixture(dir, name, text);
}
