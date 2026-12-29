import type { LoggingConfig } from '../config.js';
import type { Logger } from '../logger.js';
import type { Paths } from '../paths.js';
import type { NormalizedEvent } from '../providers/types.js';
import type { SymphonyStore } from '../store/index.js';
import { redact } from '../retention.js';
import { fmtDuration, squash } from '../util.js';
import { sampleUsage, type UsageSample } from './usage.js';

// One foreground phase per daemon. Watch and timeout checks are concurrent
// observers, so they must never replace the worker or reset its activity clock.
export const liveProgress = new WeakMap<Paths, LiveProgress>();

export function clean(value: string) {
  return squash(redact(value.replace(/\x1b\[[0-9;]*[a-z]/gi, '').replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\b(?:https?|ssh):\/\/\S+/gi, '[url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/(\b(?:api[_-]?key|password|secret|token|authorization)["']?\s*(?:[:=]|\s)\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[redacted]')), 220);
}

function filename(value: string) {
  const name = value.match(/(?:^|[\s/\\'"])([a-z0-9_][a-z0-9_.-]{0,70}\.(?:py|gd|gdshader|ts|tsx|cpp|json|md|rs|[cm]?js|cs|go))\b/i)?.[1];
  return name && !/secret|password|token|credential|\.env/i.test(name) ? ' ' + name : '';
}

// Use categories and file names, never echo model text, shell arguments,
// queries, tool results or reasoning to the project-wide log.
export function toolActivity(name: string, hint: string) {
  if (/search|browse|fetch/i.test(name)) return 'Researching sources';
  if (/edit|write|patch/i.test(name)) return 'Editing' + filename(hint);
  if (/read|open/i.test(name)) return 'Reading' + filename(hint);
  if (/shell|command|exec|bash/i.test(name)) {
    if (/Get-Content|Select-String|\b(?:cat|rg|grep|head|tail)\b/i.test(hint)) return 'Inspecting files' + filename(hint);
    if (/\b(?:pytest|test|npm test|verify|validate)\b|(?:test|check|validate)_/i.test(hint)) return 'Running checks' + filename(hint);
    if (/\bgit\s+(?:diff|status|log|show)\b/.test(hint)) return 'Inspecting Git changes';
    if (/\b(?:Get-ChildItem|Get-Item|ls|find)\b/i.test(hint)) return 'Listing files';
    if (/\b(?:python|python3|node)\b/i.test(hint)) return 'Running script' + filename(hint);
    if (/\b(?:curl|wget|Invoke-WebRequest)\b/i.test(hint)) return 'Checking external sources';
    return 'Running command' + filename(hint);
  }
  return 'Using tool';
}

export function checkName(cmd: string) {
  const script = filename(cmd).trim();
  if (script) return script;
  return cmd.match(/^\s*(npm test|cargo test|pytest|ctest|dotnet test|go test)\b/i)?.[1] ?? 'project check';
}

type Phase = {
  task?: string; title: string; since: number; activity: number; lastDetail: number;
  timeoutMs: number; pid?: number; usage?: UsageSample; tools: number; lines: number;
  detail?: string; lastLine?: string;
};

export class LiveProgress {
  private phase?: Phase;
  private lastBeat = Date.now();
  private sampling = false;
  private closed = false;
  constructor(private config: LoggingConfig, private store: SymphonyStore, private log: Logger,
    private runId: string, private taskSet: string, private sample = sampleUsage) {}

  private emit(message: string, task?: string, level: 'info' | 'warning' | 'error' = 'info') {
    if (this.closed || (this.config.level === 'quiet' && level === 'info')) return;
    const line = (task ? clean(task) + ' · ' : '') + clean(message);
    try { this.log[level === 'warning' ? 'warn' : level](line); } catch { /* best effort */ }
    try {
      this.store.addEvent({ runId: this.runId, taskSet: this.taskSet, taskId: task, type: 'progress', level, message: line });
    } catch { /* the observer never fails work */ }
  }

  review(task:string,stage:string,verdict:string,blocking:number,round?:number) {
    this.emit(stage+(round ? ' round '+round : '')+' · '+verdict+' · '+blocking+' blocking',task);
  }

  milestone(task: string, action: string) {
    try {
      const row = this.store.getTask(task, this.taskSet);
      const children = row?.parent_id ? this.store.listTasks(this.taskSet)
        .filter(t => t.parent_id === row.parent_id && t.status !== 'superseded') : [];
      const done = children.filter(t => ['done', 'accepted'].includes(t.status)).length;
      const count = children.length ? ' · ' + done + '/' + children.length + ' subtasks done' : '';
      this.emit(action + count + ' · ' + (row?.attempts ?? 0) + ' failed attempts · ' + (row?.title ?? ''), task);
    } catch { /* optional context */ }
  }

  begin(title: string, timeoutMs: number, task?: string) {
    const now = Date.now();
    const phase: Phase = { title, task, timeoutMs, since: now, activity: now, lastDetail: 0, tools: 0, lines: 0 };
    this.phase = phase;
    this.lastBeat = now;
    this.emit(title + ' started · timeout ' + fmtDuration(timeoutMs / 1000), task);
    const buffers = { stdout: '', stderr: '' };
    const detail = (line: string, important = false) => {
      const repeated = phase.detail === line;
      const time = Date.now();
      const interval = this.config.level === 'verbose' ? 1000 : repeated ? 60000 : 15000;
      if (!important && time - phase.lastDetail < interval) return;
      phase.detail = line;
      phase.lastDetail = time;
      this.emit(title + ' · ' + line, task, important ? 'warning' : 'info');
    };
    const counts = new Map<string,number>();
    let lastPass = 0;
    const output = (line: string) => {
      if (!line.trim() || !this.config.streamVerification) return;
      phase.lines++;
      // Only expose a structured result and check identifier. Omit details,
      // including arbitrary stdout, stack traces and environment dumps.
      const match = line.trim().match(/^\[(passed|failed|skipped|blocked|running)\s*\]\s+([\w.-]{1,70})\b/i);
      if (match) {
        const summary = match[1].toLowerCase() + ' ' + match[2];
        const kind = match[1].toLowerCase();
        if(kind!=='running')counts.set(kind,(counts.get(kind)??0)+1);
        if(kind==='passed' && this.config.level!=='verbose'){
          if(lastPass && Date.now()-lastPass<1000)return;
          lastPass=Date.now();
        }
        if (summary !== phase.lastLine && (phase.lines <= 150 || kind==='failed' || kind==='blocked')) {
          phase.lastLine = summary;
          phase.detail = summary;
          this.emit(title + ' · ' + summary, task, /failed|blocked/i.test(match[1]) ? 'warning' : 'info');
        }
      } else if (/^(?:ok|not ok) \d+\b|^\s*(?:PASS|FAIL)\s/.test(line)) {
        detail('Test output · ' + phase.lines + ' lines', /^(?:not ok|FAIL)/.test(line));
      } else if (this.config.level === 'verbose') detail('Output · ' + phase.lines + ' lines');
    };
    return {
      spawn: (pid: number) => { phase.pid = pid; },
      agent: (ev: NormalizedEvent) => {
        if (ev.kind === 'raw') return;
        phase.activity = Date.now();
        if (ev.kind === 'tool_use' && this.config.showAgentActivity) {
          phase.tools++;
          // A Windows runtime path can consume the entire short provider hint.
          // Classify the command locally without ever emitting the arguments.
          const input = ev.input;
          const command = input && typeof input === 'object' && 'command' in input ? input.command : undefined;
          detail(toolActivity(ev.name, typeof command === 'string' ? command.slice(0, 4096) : ev.hint));
        }
      },
      chunk: (stream: 'stdout' | 'stderr', chunk: string) => {
        phase.activity = Date.now();
        if (!this.config.streamVerification) return;
        const lines = (buffers[stream] + chunk).split(/[\r\n]/);
        buffers[stream] = lines.pop()!.slice(0, 512);
        for (const line of lines) output(line);
      },
      end: (status: string, failed = false) => {
        if (this.phase !== phase) return;
        output(buffers.stdout);
        output(buffers.stderr);
        this.phase = undefined;
        this.lastBeat = Date.now();
        this.emit(title + ' · ' + status + ' · ' + fmtDuration((this.lastBeat - now) / 1000) +
          (counts.size ? ' · '+Array.from(counts,([kind,n])=>n+' '+kind).join(', ') : '') +
          (phase.lines ? ' · ' + phase.lines + ' lines' : ''), task, failed ? 'error' : 'info');
      },
    };
  }

  async tick(now = Date.now()) {
    const interval = this.config.heartbeatSeconds * 1000;
    if (!interval || this.closed || this.sampling || this.config.level === 'quiet' || now - this.lastBeat < interval) return;
    this.lastBeat = now;
    const p = this.phase;
    if (!p) {
      this.emit('Controller running · between sessions');
      return;
    }
    this.sampling = true;
    try {
      const usage = this.config.showResourceUsage && p.pid ? await this.sample(p.pid) : undefined;
      if (this.closed || this.phase !== p) return;
      const active = usage && (p.usage ? usage.cpu > p.usage.cpu + 0.05 || usage.check !== p.usage.check : usage.cpu > 0.05);
      if (active) p.activity = Math.max(now, p.activity);
      p.usage = usage;
      const idle = Math.max(0, now - p.activity);
      const suspect = idle >= Math.max(5 * interval, 300000);
      const state = suspect ? 'Possible stall' : idle >= interval ? 'Quiet' : 'Active';
      const fields = [state, p.title, fmtDuration((now - p.since) / 1000) + ' elapsed',
        'last activity ' + fmtDuration(idle / 1000) + ' ago',
        fmtDuration(Math.max(0, p.timeoutMs - now + p.since) / 1000) + ' left'];
      if (usage?.check && this.config.streamVerification) fields.push(usage.check);
      else if (p.detail) fields.push(p.detail);
      if (p.tools) fields.push(p.tools + ' tools');
      if (p.lines) fields.push(p.lines + (p.lines === 1 ? ' line' : ' lines'));
      if (usage) fields.push('CPU ' + usage.cpu.toFixed(1) + 's', usage.mib + ' MiB');
      this.emit(fields.join(' · '), p.task, suspect ? 'warning' : 'info');
    } finally { this.sampling = false; }
  }

  finish(status: string, reason?: string, retry?: string) {
    const failed = !['paused', 'stopped', 'done'].includes(status);
    this.emit([status, reason].filter(Boolean).join(' · '), undefined, failed ? 'error' : 'info');
    if (retry) this.emit(retry, undefined, 'warning');
    this.closed = true;
  }
}
