import { writeFileSync } from 'node:fs';
import type { Config, ModelRoleName, SessionSpec } from './config.js';
import { resolveSession } from './config.js';
import type { Logger, RunSinks } from './logger.js';
import { openRunSinks } from './logger.js';
import type { Paths } from './paths.js';
import { getProvider } from './providers/index.js';
import type { NormalizedEvent, Provider, SessionKind } from './providers/types.js';
import { renderEvent } from './render.js';
import { parseResultBlock } from './result.js';
import { startSession, type KillReason, type Session, type SessionOutcome } from './session.js';
import type { SymphonyStore } from './store/index.js';
import type { Task } from './tasks.js';
import { UsageError, ensureDir, nowIso, squash, stamp } from './util.js';
import type { CliOverrides } from './config.js';

export interface LaunchSessionOptions {
  paths: Paths;
  config: Config;
  store?: SymphonyStore;
  runId?: string;
  taskSet?: string;
  taskId?: string | null;
  kind: SessionKind;
  /** Explicit role; otherwise resolved from CLI/env/task/assignedRole/default. */
  role?: ModelRoleName | string;
  /** Pre-resolved spec (e.g. advise CLI role override). */
  spec?: SessionSpec;
  prompt: string;
  cwd?: string;
  task?: Task;
  cli?: CliOverrides;
  env?: NodeJS.ProcessEnv;
  assignedRole?: string;
  readOnly?: boolean;
  timeoutMin?: number;
  /** Provider task id for fake fixture lookup (defaults to taskId, then kind). */
  fixtureTaskId?: string;
  log?: Logger;
  live?: boolean;
  signal?: AbortSignal;
  onEvent?: (ev: NormalizedEvent) => void;
  /** Called when the session is killed by timeoutCheck/stop. */
  onKill?: (reason: KillReason) => void;
}

export interface AgentSessionResult {
  id: string;
  outcome: SessionOutcome;
  spec: SessionSpec;
  provider: Provider;
  resultBlock?: ReturnType<typeof parseResultBlock>;
  logPath?: string;
  jsonlPath?: string;
  promptPath?: string;
}

export interface AgentSessionHandle {
  id: string;
  spec: SessionSpec;
  provider: Provider;
  session: Session;
  sinks: RunSinks;
  pid?: number;
  done: Promise<AgentSessionResult>;
  kill(reason: KillReason): void;
}

/** Fail closed when an auxiliary provider cannot enforce read-only execution. */
export function assertReadOnlyProvider(provider: Provider): void {
  if (provider.readOnlyEnforcement === 'flags' || provider.readOnlyEnforcement === 'evidence') return;
  throw new UsageError(
    `provider "${provider.name}" cannot enforce read-only auxiliary sessions (no verified read-only sandbox or tool-disabled evidence-only mode). Configure an auxiliary role on a provider with enforceable read-only permissions, or disable the auxiliary feature.`,
    4,
  );
}

function newSessionId(kind: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${kind.replace(/[^a-z0-9_]/gi, '_')}_${stamp()}_${process.pid}_${rand}`;
}

function statusFromOutcome(outcome: SessionOutcome): string {
  if (outcome.timedOut) return 'killed_timeout';
  if (outcome.interrupted) return 'interrupted';
  const block = parseResultBlock(outcome.result.text || outcome.allText);
  if (block) {
    if (block.status === 'done') return 'ok';
    if (block.status === 'continue') return 'continue';
    if (block.status === 'blocked') return 'blocked';
    if (block.status === 'failed') return 'failed';
  }
  return outcome.result.ok ? 'ok' : 'failed';
}

function eventMessage(ev: NormalizedEvent): string {
  const rendered = renderEvent(ev, { maxChars: 1000, color: false, multiline: false });
  return rendered || ev.kind;
}

/**
 * Launch one provider session, persisting prompt/transcript files and (when a store + runId are
 * available) a sessions row and stream events in SQLite. Read-only auxiliary sessions fail closed.
 */
export function launchAgentSession(opts: LaunchSessionOptions): AgentSessionHandle {
  const spec = opts.spec ?? resolveSession(opts.config, {
    role: opts.role,
    cli: opts.cli,
    env: opts.env,
    task: opts.task,
    assignedRole: opts.assignedRole,
    readOnly: opts.readOnly,
    timeoutMin: opts.timeoutMin,
    kind: opts.kind,
  }).spec;
  const provider = getProvider(spec.providerName);
  const readOnly = opts.readOnly === true || spec.readOnly === true;
  if (readOnly) assertReadOnlyProvider(provider);

  const id = newSessionId(opts.kind);
  const runsDir = opts.paths.runs;
  ensureDir(runsDir);
  const sinks = openRunSinks(runsDir, id);
  const promptPath = sinks.promptPath;
  const jsonlPath = sinks.jsonlPath;
  const logPath = sinks.logPath;
  const cwd = opts.cwd ?? opts.paths.root;
  const taskIdForFake = opts.fixtureTaskId ?? (opts.taskId ? String(opts.taskId) : opts.kind);

  // Write the prompt synchronously before launching; sessions keep a byte-faithful audit copy.
  try { writeFileSync(promptPath, opts.prompt, 'utf8'); } catch { /* best effort */ }

  const effectiveSpec: SessionSpec = { ...spec, readOnly };
  const providerCommand = provider.buildCommand({
    bin: effectiveSpec.bin,
    prompt: opts.prompt,
    promptFile: promptPath,
    taskId: taskIdForFake,
    attempt: 1,
    kind: opts.kind,
    role: effectiveSpec.role,
    model: effectiveSpec.model,
    variant: effectiveSpec.variant,
    autoApprove: readOnly ? false : effectiveSpec.autoApprove,
    readOnly,
    budgetUsd: effectiveSpec.budgetUsd,
    extraArgs: effectiveSpec.extraArgs,
    cwd,
  });

  let sessionIdRow: string | undefined;
  if (opts.store && opts.runId) {
    opts.store.createSession({
      id,
      runId: opts.runId,
      taskSet: opts.taskSet ?? 'default',
      taskId: opts.taskId ?? null,
      kind: opts.kind,
      role: effectiveSpec.role ?? null,
      provider: effectiveSpec.providerName,
      model: effectiveSpec.model ?? null,
      variant: effectiveSpec.variant ?? null,
      readOnly,
      status: 'running',
      promptPath,
      logPath,
      jsonlPath,
      startedAt: nowIso(),
    });
    sessionIdRow = id;
    opts.store.addEvent({
      runId: opts.runId,
      taskSet: opts.taskSet ?? 'default',
      taskId: opts.taskId ?? null,
      sessionId: id,
      type: 'status',
      message: `${opts.kind} session started (${effectiveSpec.role ?? 'default'} · ${effectiveSpec.providerName}${effectiveSpec.model ? ` · ${effectiveSpec.model}` : ''}${readOnly ? ' · read-only' : ''})`,
    });
  }

  let spawnedPid: number | undefined;
  const session = startSession({
    spec: providerCommand,
    provider,
    cwd,
    timeoutMs: Math.max(50, Math.round((opts.timeoutMin ?? effectiveSpec.timeoutMin) * 60_000)),
    idleTimeoutMs: readOnly ? 0 : (opts.config.timeoutCheck.enabled ? 0 : Math.max(50, Math.round(opts.config.timeoutCheck.idleFallbackMin * 60_000))),
    sinks,
    liveMaxChars: 400,
    logMaxChars: 4000,
    color: false,
    live: opts.live === true,
    onSpawn: (pid) => {
      spawnedPid = pid;
      if (sessionIdRow && opts.store) opts.store.updateSession(id, { child_pid: pid });
    },
    onEvent: (ev) => {
      try { opts.onEvent?.(ev); } catch { /* observer */ }
      if (opts.store && opts.runId) {
        try {
          opts.store.addEvent({
            runId: opts.runId,
            taskSet: opts.taskSet ?? 'default',
            taskId: opts.taskId ?? null,
            sessionId: id,
            type: 'stream',
            level: ev.kind === 'error' ? 'error' : 'info',
            message: eventMessage(ev),
            payload: ev.kind === 'result' ? { kind: ev.kind, ok: ev.ok, subtype: ev.errorSubtype } : undefined,
          });
        } catch { /* event mirroring must never stop streaming */ }
      }
    },
  });

  const kill = (reason: KillReason) => {
    try { opts.onKill?.(reason); } catch { /* ignore */ }
    session.kill(reason);
  };

  const abort = () => kill('interrupt');
  if (opts.signal?.aborted) abort();
  else opts.signal?.addEventListener('abort', abort, { once: true });

  const done = (async (): Promise<AgentSessionResult> => {
    const outcome = await session.done.finally(() => opts.signal?.removeEventListener('abort', abort));
    await sinks.close().catch(() => {});
    const resultBlock = parseResultBlock(outcome.result.text || outcome.allText);
    if (sessionIdRow && opts.store) {
      const status = statusFromOutcome(outcome);
      const summary = resultBlock?.summary || squash(outcome.result.text || outcome.stderrTail || outcome.result.errorSubtype || status, 500);
      opts.store.finishSession(id, {
        status,
        summary,
        provider_sid: outcome.sessionId ?? null,
        input_tokens: outcome.usage?.inputTokens ?? null,
        cached_tokens: outcome.usage?.cachedInputTokens ?? null,
        output_tokens: outcome.usage?.outputTokens ?? null,
        reasoning_tokens: outcome.usage?.reasoningTokens ?? null,
        cost_usd: outcome.costUsd ?? null,
        duration_s: Math.round(outcome.durationMs / 1000),
        model: outcome.model ?? effectiveSpec.model ?? null,
      });
      if (opts.runId) {
        if (outcome.costUsd !== undefined) opts.store.addRunCost(opts.runId, outcome.costUsd);
        opts.store.addEvent({
          runId: opts.runId,
          taskSet: opts.taskSet ?? 'default',
          taskId: opts.taskId ?? null,
          sessionId: id,
          type: status === 'ok' ? 'status' : 'error',
          level: status === 'ok' ? 'info' : 'error',
          message: `${opts.kind} session finished: ${status}${outcome.costUsd !== undefined ? ` ($${outcome.costUsd.toFixed(4)})` : ''}${summary ? ` — ${squash(summary, 200)}` : ''}`,
        });
      }
    }
    opts.log?.info(`${opts.kind} session ${id} finished: ${outcome.result.ok ? 'ok' : (outcome.result.errorSubtype ?? 'failed')}${outcome.costUsd !== undefined ? ` · $${outcome.costUsd.toFixed(4)}` : ''}`);
    return {
      id,
      outcome,
      spec: effectiveSpec,
      provider,
      resultBlock,
      logPath,
      jsonlPath,
      promptPath,
    };
  })();

  return { id, spec: effectiveSpec, provider, session, sinks, get pid() { return spawnedPid; }, done, kill };
}

/** Await a launched session (helper for callers that don't need the handle). */
export async function runAgentSession(opts: LaunchSessionOptions): Promise<AgentSessionResult> {
  return launchAgentSession(opts).done;
}
