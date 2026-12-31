import { isRecord, num, str } from '../util.js';
import { addUsage, assertReadOnlyExtraArgs, hintFromInput, newHints, promptFileHint, promptOverflowsArgv, toText, tryJson, usageFrom } from './common.js';
import type { ClassifyHints, LineParser, NormalizedEvent, Provider } from './types.js';

/**
 * Google Antigravity CLI (`agy`) adapter. Handles the JSON event stream and single-document result
 * shapes, provider-reported usage/cost, and the effort-encoded model slugs Antigravity uses
 * (`gemini-4-neon-high`): when the model slug already encodes an effort suffix we do not emit a
 * conflicting `--effort` flag.
 */
export class AntigravityParser implements LineParser {
  readonly requiresResult = true;
  private readonly h: ClassifyHints = newHints();
  private readonly responses = new Map<number, { conversation?: string; text: string; state: string }>();
  private sessionId?: string;
  private lastText = '';
  private initEmitted = false;

  hints(): ClassifyHints { return this.h; }

  // agy concatenates narration and the final answer in result.response. Only
  // trust step boundaries when they account for the entire returned transcript.
  private finalResponse(aggregate: string) {
    const steps = [...this.responses].sort(([a], [b]) => a - b).map(([, step]) => step);
    if (steps.some(s => s.state !== 'DONE' || (s.conversation && s.conversation !== this.sessionId))) {
      return { text: aggregate, complete: false };
    }
    const final = steps.filter(s => s.text.trim()).at(-1);
    const text = final && steps.map(s => s.text).join('') === aggregate ? final.text : aggregate;
    return { text, complete: !steps.length || !!aggregate.trim() };
  }

  private collectUsage(record: Record<string, unknown>): void {
    const usage = usageFrom(record.usage) ?? usageFrom(record.stats) ?? usageFrom(record);
    if (usage) this.h.usage = addUsage(this.h.usage, usage);
    const cost = num(record.cost_usd) ?? num(record.costUsd) ?? num(record.total_cost_usd) ?? num(record.totalCostUsd) ?? num(record.cost);
    if (cost !== undefined) this.h.costUsd = (this.h.costUsd ?? 0) + cost;
  }

  private parseObject(ev: Record<string, unknown>): NormalizedEvent[] {
    const sid = str(ev.session_id) ?? str(ev.sessionId) ?? str(ev.thread_id) ?? str(ev.threadId) ?? str(ev.conversation_id) ?? str(ev.conversationId);
    if (sid) this.sessionId = sid;
    const out: NormalizedEvent[] = [];
    if (sid && !this.initEmitted) { this.initEmitted = true; out.push({ kind: 'init', sessionId: sid }); }

    const type = (str(ev.type) ?? str(ev.event) ?? str(ev.kind) ?? '').toLowerCase();
    const role = (str(ev.role) ?? '').toLowerCase();
    const status = (str(ev.status) ?? '').toLowerCase();
    const msg = isRecord(ev.message) ? ev.message : undefined;

    if (type === 'error' || ev.error !== undefined) {
      const err = ev.error;
      const text = typeof err === 'string'
        ? err
        : isRecord(err)
          ? (str(err.message) ?? toText(err))
          : (str(ev.message) ?? toText(ev));
      if (text) { this.h.errorTexts.push(text); out.push({ kind: 'error', text }); }
      return out;
    }

    // agy stream-json wraps the final response and emits tool lifecycle updates.
    // A failed read can still have a SUCCESS conversation result.
    if (type === 'result' && ev.event === 'result' && isRecord(ev.result) && 'status' in ev.result) {
      return [...out,...this.parseObject({...ev.result, type:'result', ok:ev.result.status==='SUCCESS' && ev.result.ok!==false})];
    }
    if (type === 'step_update' && isRecord(ev.step_update)) {
      const step = ev.step_update;
      const conversation = str(step.conversation_id) ?? this.sessionId;
      const index = step.step_index;
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return out;
      if (step.step_type === 'agent_response') {
        const prior = this.responses.get(index);
        if (prior && prior.state !== 'ACTIVE') return out;
        const text = (prior?.text ?? '') + (str(step.text_delta) ?? '');
        const state = step.error ? 'ERROR' : String(step.state);
        this.responses.set(index, { conversation, text, state });
        if (state === 'DONE' && text.trim()) out.push({ kind: 'text', text });
        return out;
      }
      if (step.step_type !== 'tool' || !conversation) return out;
      const toolId = conversation + '/' + String(step.step_index);
      const info = isRecord(step.tool_info) ? step.tool_info : {};
      const name = str(step.tool_name) ?? str(info.name) ?? 'tool';
      if (step.state === 'ACTIVE') {
        out.push({kind:'tool_use',toolId,name,input:info.parameters,hint:hintFromInput(info.parameters)});
      } else if (['DONE','ERROR','CANCELLED','FAILED'].includes(String(step.state))) {
        out.push({kind:'tool_result',toolId,text:'',isError:step.state!=='DONE' || !!step.error || !!info.error});
      }
      return out;
    }
    if(Array.isArray(msg?.content)){
      for(const part of msg.content)if(isRecord(part) && ['tool_use','tool_result','text'].includes(String(part.type)))
        out.push(...this.parseObject(part));
      if(out.length)return out;
    }
    if (type === 'tool_use' || type === 'tool_call' || type === 'function_call') {
      const input = ev.input ?? ev.arguments ?? ev.args ?? ev.parameters;
      const name = str(ev.name) ?? str(ev.tool) ?? str(ev.tool_name) ?? 'tool';
      out.push({ kind: 'tool_use', toolId:str(ev.id)??str(ev.tool_call_id), name, hint: hintFromInput(input), input });
      return out;
    }
    if (type === 'tool_result' || type === 'function_result') {
      const text = toText(ev.result ?? ev.output ?? ev.content ?? ev.message);
      out.push({ kind: 'tool_result', toolId:str(ev.tool_use_id)??str(ev.tool_call_id), text, isError: ev.is_error === true || ev.error !== undefined });
      return out;
    }
    if (type === 'thinking' || type === 'reasoning') {
      const text = str(ev.text) ?? str(ev.thinking) ?? str(ev.reasoning) ?? (msg ? toText(msg.content) : '');
      if (text.trim()) out.push({ kind: 'thinking', text });
      return out;
    }

    const isResult = ['result', 'complete', 'completed', 'done', 'final', 'response'].includes(type)
      || (role === 'assistant' && (ev.result !== undefined || ev.response !== undefined))
      || (ev.response !== undefined && (ev.stats !== undefined || ev.usage !== undefined || ev.status !== undefined || ev.conversation_id !== undefined || ev.conversationId !== undefined))
      || (ev.result !== undefined && ev.usage !== undefined);
    if (isResult) {
      this.collectUsage(ev);
      const aggregate = toText(ev.result ?? ev.response ?? ev.text ?? ev.content ?? (msg ? msg.content : undefined) ?? this.lastText);
      const { text, complete } = this.finalResponse(aggregate);
      const deniedActions = Array.isArray(ev.denied_actions) ? ev.denied_actions : [];
      const denied = deniedActions.length > 0;
      const ok = complete && ev.is_error !== true && ev.ok !== false && ev.success !== false
        && status !== 'error' && status !== 'failed' && status !== 'failure' && status !== 'cancelled' && status !== 'canceled' && status !== 'interrupted' && status !== 'invalid'
        && !(denied && !text.trim());
      if (!ok && text) this.h.errorTexts.push(text);
      if (denied) this.h.errorTexts.push(`agy denied ${deniedActions.length} tool action(s) in headless mode`);
      const usage = this.h.usage;
      const durationSec = num(ev.duration_seconds) ?? num(ev.durationSeconds);
      out.push({
        kind: 'result',
        ok,
        text,
        sessionId: this.sessionId,
        costUsd: this.h.costUsd,
        ...(num(ev.num_turns) !== undefined || num(ev.turns) !== undefined ? { turns: num(ev.num_turns) ?? num(ev.turns) } : {}),
        ...(num(ev.duration_ms) !== undefined || num(ev.durationMs) !== undefined || durationSec !== undefined
          ? { durationMs: num(ev.duration_ms) ?? num(ev.durationMs) ?? Math.round(durationSec! * 1000) }
          : {}),
        ...(usage ? { usage } : {}),
      });
      return out;
    }

    if (type === 'init' || type === 'start' || type === 'system' || type === 'session') {
      if (sid) out.push({ kind: 'init', sessionId: sid });
      return out;
    }

    const text = str(ev.text) ?? str(ev.content) ?? (msg ? toText(msg.content) : undefined) ?? (role === 'assistant' ? toText(ev) : undefined);
    if (text && text.trim()) {
      this.lastText = text;
      if (role === 'assistant' || type === 'text' || type === 'message' || type === 'assistant' || !type) {
        out.push({ kind: 'text', text });
      }
      return out;
    }
    this.collectUsage(ev);
    return out;
  }

  parse(line: string): NormalizedEvent[] {
    const ev = tryJson(line);
    if (!isRecord(ev)) return [{ kind: 'raw', text: line, stream: 'stdout' }];
    // Some Antigravity versions emit a final JSON document with an `events` array.
    if (Array.isArray(ev.events)) {
      const out: NormalizedEvent[] = [];
      for (const inner of ev.events) if (isRecord(inner)) out.push(...this.parseObject(inner));
      if (ev.usage || ev.stats) this.collectUsage(ev);
      return out;
    }
    return this.parseObject(ev);
  }
}

/** True when the model slug already encodes an effort suffix (e.g. `gemini-4-neon-high`). */
export function modelEncodesEffort(model: string | undefined): boolean {
  return Boolean(model && /(?:^|[-_.])(low|medium|high|xhigh|max)$/i.test(model));
}

export const antigravityProvider: Provider = {
  name: 'antigravity',
  inputs:(_,readOnly)=>readOnly?{modalities:['image'],delivery:'file_tool'}:{modalities:['text'],delivery:'none'},
  supportsBudget: false,
  supportsResume: false,
  supportsVariant: true,
  supportsMcp: false,
  readOnlyEnforcement: 'flags',
  readOnlyNote: '--mode plan --sandbox --no-server (never --dangerously-skip-permissions) for auxiliary sessions',
  authCheckArgs: ['models'],
  buildCommand(o) {
    // agy 1.6.4 parses `-p`/`--print` as taking the prompt value itself: a bare `-p` followed by
    // `--output-format` consumes that flag as the prompt and exits 2. Put output/model flags first
    // and attach the prompt with `-p=<prompt>` as the final argument.
    const files=o.imageFiles??[];
    if(files.length && (!o.readOnly || files.length!==o.attachments?.length))throw Error('Invalid file review');
    const args = ['--output-format', 'stream-json'];
    if (o.readOnly) {
      assertReadOnlyExtraArgs('antigravity', o.extraArgs);
    } else if (o.autoApprove) {
      args.push('--dangerously-skip-permissions');
    }
    if (o.model) args.push('--model', o.model);
    // Effort-encoded slugs (gemini-4-neon-high) already carry the effort; passing --effort as well
    // conflicts with the slug on some agy builds.
    if (o.variant && !modelEncodesEffort(o.model)) args.push('--effort', o.variant);
    args.push(...o.extraArgs);
    if (o.readOnly) {
      // Verified agy flags: --mode plan + boolean --sandbox + embedded server (--no-server).
      // Headless agy soft-denies every tool needing approval, including read-only shell commands
      // the reviewer uses to inspect the repo. Grant tools for this session only; plan mode keeps
      // the agent read-only while the terminal sandbox contains command execution.
      // Enforced last so configured extraArgs cannot weaken the read-only profile.
      args.push('--mode', 'plan', '--sandbox', '--no-server');
      args.push(`--settings=${JSON.stringify({ permissions: { allow: ['command(*)', 'read_file(*)'] } })}`);
    }
    const prompt = promptOverflowsArgv(o) ? promptFileHint(o.promptFile) : o.prompt;
    args.push(`-p=${prompt}`);
    return { bin: o.bin, args,...(files.length?{delivered:o.attachments?.map(a=>a.sha256)}:{}) };
  },
  createParser: () => new AntigravityParser(),
};
