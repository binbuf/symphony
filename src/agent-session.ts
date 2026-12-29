import { OperatorStop, checkInterruption } from './quit.js';
import { liveProgress } from './monitors/live-progress.js';
import { requireInputs,verifyDelivery } from './media.js';
import { redact } from './retention.js';
import { readFileSync,unlinkSync,writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { childEnvironment } from './pilot/environment.js';
import { isolatedWorker } from './pilot/worker.js';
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
  onRegistered?:(sessionId:string)=>void;
  attachments?:import('./providers/types.js').DeliveredAttachment[];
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

/** Error thrown centrally before launching any provider session when a run ceiling is reached. */
export class RunCeilingError extends Error {
  readonly category = 'budget' as const;
  readonly taskId?: string;
  constructor(message: string, taskId?: string) {
    super(message);
    this.name = 'RunCeilingError';
    this.taskId = taskId;
  }
}

/**
 * Enforce run-wide cost, session-count, and token ceilings centrally BEFORE launching any provider
 * session (covering execution, retries, verify repairs, nudges, pre/post reviews, gap analyses,
 * durable review passes, and stop audits).
 */
export function assertRunCeilings(
  store: SymphonyStore,
  runId: string,
  config: Config,
  taskId?: string | null,
): void {
  if (config.limits.maxCostUsdPerRun > 0) {
    const run = store.getRun(runId);
    if (run && run.total_cost_usd >= config.limits.maxCostUsdPerRun) {
      throw new RunCeilingError(
        `run cost $${run.total_cost_usd.toFixed(4)} reached maxCostUsdPerRun (${config.limits.maxCostUsdPerRun})`,
        taskId ?? undefined,
      );
    }
  }
  if (config.limits.maxSessionsPerRun > 0 || config.limits.maxTokensPerRun > 0) {
    const rows = store.listSessions({ runId });
    let unmeteredSessions = 0;
    let totalTokens = 0;
    for (const s of rows) {
      if (s.cost_usd === null || s.cost_usd === undefined) unmeteredSessions += 1;
      totalTokens += Number(s.input_tokens ?? 0) + Number(s.output_tokens ?? 0) + Number(s.reasoning_tokens ?? 0);
    }
    if (config.limits.maxSessionsPerRun > 0 && rows.length >= config.limits.maxSessionsPerRun) {
      throw new RunCeilingError(
        `run session count ${rows.length} reached maxSessionsPerRun (${config.limits.maxSessionsPerRun}; unmetered=${unmeteredSessions}, tokens=${totalTokens})`,
        taskId ?? undefined,
      );
    }
    if (config.limits.maxTokensPerRun > 0 && totalTokens >= config.limits.maxTokensPerRun) {
      throw new RunCeilingError(
        `run token usage ${totalTokens} reached maxTokensPerRun (${config.limits.maxTokensPerRun}; sessions=${rows.length}, unmetered=${unmeteredSessions})`,
        taskId ?? undefined,
      );
    }
  }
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
  checkInterruption(opts.signal);
  if (opts.paths.pilot) {
    if(opts.config.execution.profile==='windows_appcontainer' && !opts.paths.pilot.isolated)
      throw new UsageError('An isolated session cannot use the host runtime',4);
    opts.paths.pilot.assertCurrent();
    if (opts.cwd && opts.cwd !== opts.paths.root) throw new UsageError('Pilot sessions require the private worktree');
  } else if (opts.config.execution.profile !== 'standard') {
    throw new UsageError('Pilot sessions require a recorded workspace');
  }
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
  if(opts.attachments?.length){
    if (!readOnly || (opts.kind !== 'art_pass' && opts.kind !== 'author_review')) throw new UsageError('Unexpected media delivery',4);
    requireInputs(provider,spec.model,opts.attachments.map(a=>a.modality),true);
    verifyDelivery(opts.attachments);
  }
  if (opts.store && opts.runId) {
    assertRunCeilings(opts.store, opts.runId, opts.config, opts.taskId);
  }

  const id = newSessionId(opts.kind);
  const pilot = opts.paths.pilot;
  const budget = pilot?.budget;
  let replacementEnv: NodeJS.ProcessEnv | undefined;
  let publicPrompt: string | undefined;
  if (pilot) {
    pilot.authorized?.();
    if (!budget || budget.runId !== opts.runId || !opts.store || opts.store.getRun(budget.runId)?.workspace_id !== pilot.row.id) {
      throw new UsageError('Pilot session requires an active workspace budget');
    }
    if (provider.name !== 'fake') throw new UsageError('No credential-isolated provider route for ' + provider.name);
    const scratch = join(pilot.layout.checks, 'session-' + id);
    replacementEnv = childEnvironment(scratch);
    publicPrompt = join(scratch, 'prompt.md');
    writeFileSync(publicPrompt, opts.prompt, { flag: 'wx', mode: 0o600 });
  }
  const runsDir = opts.paths.runs;
  ensureDir(runsDir);
  const sinks = openRunSinks(runsDir, id);
  const promptPath = sinks.promptPath;
  const jsonlPath = sinks.jsonlPath;
  const logPath = sinks.logPath;
  const cwd = opts.cwd ?? opts.paths.root;
  const taskIdForFake = opts.fixtureTaskId ?? (opts.taskId ? String(opts.taskId) : opts.kind);

  const images:string[]=[];
  const canonicalPath=(name:string)=>{
    const absolute=resolve(cwd,name);
    return process.platform==='win32'?absolute.toLowerCase():absolute;
  };
  const pendingReads=new Map<string,string>();
  const observed=new Set<string>();
  const fileTool=provider.inputs?.(spec.model,readOnly)?.delivery==='file_tool';
  const cleanup=()=>{for(const path of images)try{unlinkSync(path);}catch{/* best effort */}};
  let prompt=opts.prompt;
  if(opts.attachments?.length && (provider.name==='codex'||provider.name==='antigravity')){
    try{
      for(const a of opts.attachments){
        const path=join(runsDir,id+'-'+images.length+'.png');
        writeFileSync(path,a.bytes,{flag:'wx',mode:0o600});
        images.push(path);
      }
      if(fileTool)prompt+='\nUse read_file on each exact image path. Report unassessed if any image cannot be seen.\n'+
        JSON.stringify(images.map((path,i)=>({path,artifactId:opts.attachments![i].artifactId})));
    }catch(e){cleanup();throw e;}
  }

  // Write the prompt synchronously before launching; sessions keep a byte-faithful audit copy.
  try { writeFileSync(promptPath, prompt,{encoding:'utf8',mode:0o600,flag:'wx'}); } catch { /* best effort */ }

  const effectiveSpec: SessionSpec = { ...spec, readOnly };
  let isolated:ReturnType<typeof isolatedWorker>|undefined;
  let sessionIdRow: string | undefined;
  const prepare = () => {
    const providerCommand = provider.buildCommand({
      bin: effectiveSpec.bin,attachments:opts.attachments,
      prompt,imageFiles:images,
      promptFile: publicPrompt ?? promptPath,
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

    if(opts.attachments?.length && JSON.stringify(providerCommand.delivered)!==JSON.stringify(opts.attachments.map(a=>a.sha256)))
      throw new UsageError('Unassessed media. Adapter failed to attach the manifest.',4);
    const requested = (opts.timeoutMin ?? effectiveSpec.timeoutMin)*60000;
    if(pilot?.isolated) isolated=isolatedWorker(pilot,join(pilot.layout.checks,'w-'+id.slice(-16)),providerCommand,
      budget!.deadline(requested),readOnly);
    const register = () => {
      if(budget && pilot && opts.store){
        const parent=opts.taskId ? opts.store.getTask(opts.taskId,pilot.row.task_set)?.parent_id : null;
        // Only the offline fixture driver is permitted here. It does not consume a budget argument.
        effectiveSpec.budgetUsd=budget.reserve(id,spec,parent ?? opts.taskId ?? undefined,opts.kind);
      }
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
        opts.onRegistered?.(id);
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

      const ms=budget ? budget.deadline(requested) : Math.max(50,Math.round(requested));
      if(isolated) isolated.spec.args[0]=String(ms);
      return {providerCommand,timeoutMs:isolated ? ms+8000 : ms};
    };
    return budget || (opts.onRegistered && opts.store) ? opts.store!.transaction(register) : register();
  };
  const {providerCommand,timeoutMs}=(()=>{
    try {return prepare();}
    catch(e){
      cleanup();
      void sinks.close().catch(()=>{});
      isolated?.release();
      throw e;
    }
  })();
  let spawnedPid: number | undefined;
  const activity = opts.kind === 'watch' || opts.kind === 'timeout_check' ? undefined :
    liveProgress.get(opts.paths)?.begin(opts.kind.replaceAll('_', ' ') + ' · ' + effectiveSpec.providerName, timeoutMs, opts.taskId ?? undefined);
  const session = startSession({
    replacementEnv:isolated?.env ?? replacementEnv,
    spec: isolated?.spec ?? providerCommand,
    provider,
    cwd:isolated?.cwd ?? cwd,
    timeoutMs,
    idleTimeoutMs: readOnly ? 0 : (opts.config.timeoutCheck.enabled ? 0 : Math.max(50, Math.round(opts.config.timeoutCheck.idleFallbackMin * 60_000))),
    sinks,
    liveMaxChars: 400,
    logMaxChars: 4000,
    color: false,
    live: opts.live === true,
    onSpawn: (pid) => {
      spawnedPid = pid;
      activity?.spawn(pid);
      if (sessionIdRow && opts.store) opts.store.updateSession(id, { child_pid: pid });
    },
    onEvent: (ev) => {
      activity?.agent(ev);
      if(fileTool && images.length){
        if(ev.kind==='tool_use' && ev.name==='read_file' && ev.toolId && ev.input && typeof ev.input==='object'){
          const values=Object.entries(ev.input as Record<string,unknown>)
            .filter(([key,v])=>/^(path|file_?path|absolute_?path)$/i.test(key) && typeof v==='string')
            .map(([,v])=>canonicalPath(v as string));
          const path=values.length===1 && images.find(file=>canonicalPath(file)===values[0]);
          if(path)pendingReads.set(ev.toolId,path);
        }
        if(ev.kind==='tool_result' && ev.toolId){
          const path=pendingReads.get(ev.toolId);
          if(path && !ev.isError)observed.add(path);
          pendingReads.delete(ev.toolId);
        }
      }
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
            message: redact(eventMessage(ev)),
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

  const abort = () => kill(opts.signal?.reason instanceof OperatorStop && opts.signal.reason.mode === 'force_stop' ? 'force' : 'interrupt');
  if (opts.signal?.aborted) abort();
  else opts.signal?.addEventListener('abort', abort, { once: true });

  const done = (async (): Promise<AgentSessionResult> => {
    try {
      const outcome = await session.done.finally(() => opts.signal?.removeEventListener('abort', abort));
      if(images.length && (fileTool && observed.size!==images.length || !images.every((path,i)=>{
        try{return readFileSync(path).equals(opts.attachments![i].bytes);}catch{return false;}
      }))){
        outcome.result.ok=false;
        outcome.result.errorSubtype='unassessed_media';
      }
      activity?.end(statusFromOutcome(outcome), !outcome.result.ok);
      await sinks.close().catch(() => {});
      if (budget && outcome.shutdownError) throw new UsageError('Unable to confirm pilot shutdown: ' + outcome.shutdownError);
      const resultBlock = parseResultBlock(outcome.result.text || outcome.allText);
      if (sessionIdRow && opts.store) {
        const status = statusFromOutcome(outcome);
        const summary = redact(resultBlock?.summary || squash(outcome.result.text || outcome.stderrTail || outcome.result.errorSubtype || status, 500));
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
          const totalTokens = (outcome.usage?.inputTokens ?? 0) + (outcome.usage?.outputTokens ?? 0) + (outcome.usage?.reasoningTokens ?? 0);
          const usageNote = outcome.costUsd !== undefined
            ? ` ($${outcome.costUsd.toFixed(4)})`
            : ` (unmetered${totalTokens > 0 ? `, ${totalTokens} tok` : ''})`;
          opts.store.addEvent({
            runId: opts.runId,
            taskSet: opts.taskSet ?? 'default',
            taskId: opts.taskId ?? null,
            sessionId: id,
            type: status === 'ok' ? 'status' : 'error',
            level: status === 'ok' ? 'info' : 'error',
            message: `${opts.kind} session finished: ${status}${usageNote}${summary ? ` — ${squash(summary, 200)}` : ''}`,
          });
          if (outcome.costUsd === undefined && (opts.config.limits.maxCostUsdPerRun > 0 || opts.config.limits.maxCostUsdPerTask > 0)) {
            opts.store.addEvent({
              runId: opts.runId,
              taskSet: opts.taskSet ?? 'default',
              taskId: opts.taskId ?? null,
              sessionId: id,
              type: 'unmetered_usage',
              level: 'warning',
              message: `provider "${effectiveSpec.providerName}" did not report USD cost for ${opts.kind} session ${id}${totalTokens > 0 ? ` (${totalTokens} tokens)` : ''}; dollar ceilings cannot bound unmetered providers — configure limits.maxSessionsPerRun or limits.maxTokensPerRun`,
            });
          }
        }
      }
      budget?.settle(id, !spawnedPid && outcome.spawnError ? 0 : outcome.costUsd);
      if(isolated){
        const clean=outcome.exitCode===0 && !outcome.timedOut && !outcome.stalled && !outcome.interrupted;
        isolated.finish(clean && outcome.result.ok);
        if(!clean && !(outcome.interrupted && opts.signal?.reason instanceof OperatorStop))
          throw new UsageError('Isolated worker did not complete cleanly',4);
      }
      pilot?.assertCurrent();
      if (opts.signal?.reason instanceof OperatorStop) {
        if (outcome.shutdownError) throw new UsageError('Cannot confirm provider shutdown: ' + outcome.shutdownError, 3);
        checkInterruption(opts.signal);
      }
      const logUsage = outcome.costUsd !== undefined
        ? ` · $${outcome.costUsd.toFixed(4)}`
        : ` · unmetered${outcome.usage ? ` (${(outcome.usage.inputTokens ?? 0) + (outcome.usage.outputTokens ?? 0) + (outcome.usage.reasoningTokens ?? 0)} tok)` : ''}`;
      opts.log?.info(`${opts.kind} session ${id} finished: ${outcome.result.ok ? 'ok' : (outcome.result.errorSubtype ?? 'failed')}${logUsage}`);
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
    } finally { cleanup(); activity?.end('interrupted', true); isolated?.release(); }
  })();

  return { id, spec: effectiveSpec, provider, session, sinks, get pid() { return spawnedPid; }, done, kill };
}

/** Await a launched session (helper for callers that don't need the handle). */
export async function runAgentSession(opts: LaunchSessionOptions): Promise<AgentSessionResult> {
  return launchAgentSession(opts).done;
}
