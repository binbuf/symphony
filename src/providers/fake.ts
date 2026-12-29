import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ClaudeParser } from './claude.js';
import type { Provider } from './types.js';

/**
 * Test double. Replays a Claude-format NDJSON fixture through a tiny Node script so the whole
 * pipeline (spawn, streaming, parsing, commit, retry, halt) runs without an LLM.
 *
 * Fixture directory: SYMPHONY_FAKE_FIXTURES (default <cwd>/.symphony/fixtures). Lookup order:
 *   <taskId>.<kind>.jsonl  →  <taskId>.jsonl  →  default.<kind>.jsonl  →  default.jsonl
 * where kind is task | resume | nudge | continue | escalate | fallback | wrapup | judge. Control lines the fake agent
 * interprets instead of echoing:
 *   {"type":"fake_write","path":"rel/file","content":"..."}   write a file (simulated work)
 *   {"type":"fake_rm","path":"rel/file-or-dir"}                   delete a file or directory
 *   {"type":"fake_run","command":"git checkout -b other"}      run a shell command in the project
 *   {"type":"fake_stderr","text":"..."}                        print to stderr
 *   {"type":"fake_sleep","ms":1500}                            pause
 *   {"type":"fake_exit","code":1}                              exit code at the end
 *
 * It reports `supportsVariant: true` (the variant is accepted and ignored) so tests can exercise
 * variant-gated harness behaviour — flex capacity handling, variant allowlists — without an LLM.
 */
export const fakeProvider: Provider = {
  name: 'fake',
  inputs:model=>model==='fixture-media'
    ? {modalities:['image','audio','video','pdf'],delivery:'native'}
    : model==='fixture-image'?{modalities:['image'],delivery:'native'}:{modalities:['text'],delivery:'none'},
  supportsBudget: true,
  supportsResume: true,
  supportsVariant: true,
  supportsMcp: false,
  readOnlyEnforcement: 'evidence',
  readOnlyNote: 'test double receives evidence-only prompts and performs no repository tools unless its fixture asks',
  buildCommand(o) {
    const dir = process.env.SYMPHONY_FAKE_FIXTURES ?? join(o.cwd, '.symphony', 'fixtures');
    const role = o.role ?? '';
    const candidates = [
      ...(role ? [`${o.taskId}.${o.kind}.${role}.jsonl`, `${o.taskId}.${role}.jsonl`, `default.${o.kind}.${role}.jsonl`] : []),
      `${o.taskId}.${o.kind}.jsonl`, `${o.taskId}.jsonl`, `default.${o.kind}.jsonl`, 'default.jsonl',
    ];
    const fixture = candidates.map((c) => join(dir, c)).find((p) => existsSync(p)) ?? join(dir, candidates[0]);
    // Prefer the compiled script; fall back to the TypeScript source (via tsx) when running from src.
    let script = join(import.meta.dirname, 'fake-agent.js');
    const loader: string[] = [];
    if (!existsSync(script)) {
      const ts = join(import.meta.dirname, 'fake-agent.ts');
      if (existsSync(ts)) {
        script = ts;
        try { loader.push('--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href); } catch { /* let it fail loudly */ }
      }
    }
    return {
      bin: process.execPath,
      args: [...loader, script, fixture],
      stdinPayload: o.attachments?.length?JSON.stringify({prompt:o.prompt,
        attachments:o.attachments.map(({bytes,...meta})=>({...meta,data:bytes.toString('base64')}))}):o.prompt,
      delivered:o.attachments?.map(a=>a.sha256),
      env: { SYMPHONY_FAKE_TASK: o.taskId, SYMPHONY_FAKE_KIND: o.kind, SYMPHONY_FAKE_ROLE: o.role ?? '', SYMPHONY_FAKE_RESUME: o.resumeId ?? '' },
    };
  },
  createParser: () => new ClaudeParser(),
};
