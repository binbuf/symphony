import { isRecord, num, str } from '../util.js';
import { assertReadOnlyExtraArgs, compactUsage, hintFromInput, newHints, promptFileHint, promptOverflowsArgv, sumCounts, toText, tryJson } from './common.js';
import type { ClassifyHints, LineParser, NormalizedEvent, Provider, TokenUsage } from './types.js';

/**
 * Claude Code's result `usage`: `input_tokens` excludes cache activity, and cache reads/creations
 * are reported separately, so both are summed into `cachedInputTokens`.
 */
function claudeUsage(x: unknown): TokenUsage | undefined {
  if (!isRecord(x)) return undefined;
  return compactUsage({
    inputTokens: num(x.input_tokens),
    cachedInputTokens: sumCounts(num(x.cache_read_input_tokens), num(x.cache_creation_input_tokens)),
    outputTokens: num(x.output_tokens),
    totalTokens: num(x.total_tokens),
  });
}

/**
 * Claude Code `claude -p --output-format stream-json --verbose`.
 * Whitelist parser: a real session emits hundreds of `system/*`, `tool_progress`, `rate_limit_event`
 * and `stream_event` lines that are noise for our purposes.
 */
export class ClaudeParser implements LineParser {
  private readonly h: ClassifyHints = newHints();

  hints(): ClassifyHints { return this.h; }

  parse(line: string): NormalizedEvent[] {
    const ev = tryJson(line);
    if (!isRecord(ev)) return [{ kind: 'raw', text: line, stream: 'stdout' }];
    switch (ev.type) {
      case 'system': {
        if (ev.subtype === 'init') return [{ kind: 'init', sessionId: str(ev.session_id) ?? '', model: str(ev.model) }];
        if (ev.subtype === 'api_retry') {
          const cat = str(ev.error) ?? 'unknown';
          this.h.apiErrorCategories.push(cat);
          const text = `api_retry ${cat} attempt ${ev.attempt ?? '?'}/${ev.max_retries ?? '?'}${ev.error_status ? ` http ${ev.error_status}` : ''}${ev.retry_delay_ms ? ` next in ${Math.round(Number(ev.retry_delay_ms) / 1000)}s` : ''}`;
          this.h.errorTexts.push(text);
          return [{ kind: 'error', text }];
        }
        if (ev.subtype === 'permission_denied') {
          const text = `permission denied: ${str(ev.tool_name) ?? toText(ev.tool_use ?? ev.reason ?? '')}`;
          return [{ kind: 'error', text }];
        }
        return [];
      }
      case 'assistant': {
        const content = isRecord(ev.message) && Array.isArray(ev.message.content) ? ev.message.content : [];
        const out: NormalizedEvent[] = [];
        for (const b of content) {
          if (!isRecord(b)) continue;
          if (b.type === 'thinking') { const t = str(b.thinking) ?? ''; if (t.trim()) out.push({ kind: 'thinking', text: t }); }
          else if (b.type === 'text') { const t = str(b.text) ?? ''; if (t.trim()) out.push({ kind: 'text', text: t }); }
          else if (b.type === 'tool_use') out.push({ kind: 'tool_use', name: str(b.name) ?? 'tool', hint: hintFromInput(b.input), input: b.input });
        }
        return out;
      }
      case 'user': {
        const content = isRecord(ev.message) && Array.isArray(ev.message.content) ? ev.message.content : [];
        const out: NormalizedEvent[] = [];
        for (const b of content) {
          if (isRecord(b) && b.type === 'tool_result') out.push({ kind: 'tool_result', text: toText(b.content), isError: b.is_error === true });
        }
        return out;
      }
      case 'result': {
        const subtype = str(ev.subtype) ?? 'success';
        const ok = ev.is_error !== true && subtype === 'success';
        const text = toText(ev.result);
        if (!ok) {
          this.h.errorTexts.push(text);
          if (Array.isArray(ev.errors)) for (const e of ev.errors) this.h.errorTexts.push(toText(e));
        }
        const cost = num(ev.total_cost_usd);
        if (cost !== undefined) this.h.costUsd = cost;
        const usage = claudeUsage(ev.usage);
        if (usage) this.h.usage = usage;
        return [{
          kind: 'result', ok, text,
          sessionId: str(ev.session_id), costUsd: cost, turns: num(ev.num_turns),
          errorSubtype: ok ? undefined : subtype, durationMs: num(ev.duration_ms),
          ...(usage ? { usage } : {}),
        }];
      }
      default:
        return [];
    }
  }
}

export const claudeProvider: Provider = {
  name: 'claude',
  supportsBudget: true,
  supportsResume: true,
  supportsVariant: true,
  supportsMcp: true,
  readOnlyEnforcement: 'flags',
  readOnlyNote: '--permission-mode acceptEdits with --allowedTools Read and --disallowedTools Edit, Write, NotebookEdit, Bash',
  authCheckArgs: ['auth', 'status'],
  buildCommand(o) {
    // The prompt is the argument after `-p`; no stdin and no base-prompt wrapper. It only leaves
    // argv when a Windows `.cmd` shim would overflow cmd.exe, when the file the runner already
    // wrote is named instead.
    const prompt = promptOverflowsArgv(o) ? promptFileHint(o.promptFile) : o.prompt;
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
    if (o.resumeId) args.push('--resume', o.resumeId);
    if (o.model) args.push('--model', o.model);
    // Claude Code's session effort knob: low | medium | high | xhigh | max.
    if (o.variant) args.push('--effort', o.variant);
    if (o.budgetUsd !== undefined) args.push('--max-budget-usd', String(o.budgetUsd));
    if (o.readOnly) {
      assertReadOnlyExtraArgs('claude', o.extraArgs);
      // Read-only sessions may read but not write or run commands: allow Read, block the write/shell tools.
      // Extra args come first so the enforced read-only flags are the final word.
      args.push(...o.extraArgs);
      args.push('--permission-mode', 'acceptEdits', '--permission-prompts', 'none', '--allowedTools', 'Read', '--disallowedTools', 'Edit', 'Write', 'NotebookEdit', 'Bash');
    } else {
      if (o.autoApprove) args.push('--dangerously-skip-permissions');
      else args.push('--permission-mode', 'acceptEdits', '--permission-prompts', 'none');
      args.push(...o.extraArgs);
    }
    return { bin: o.bin, args };
  },
  createParser: () => new ClaudeParser(),
};
