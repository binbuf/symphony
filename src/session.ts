import { redact } from './retention.js';
import { confirmTreeExit, terminateWindowsTree } from './process-tree.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { RunSinks } from './logger.js';
import type { ClassifyHints, NormalizedEvent, Provider, ResultEvent, SpawnSpec, TokenUsage } from './providers/types.js';
import { renderEvent } from './render.js';
import { resolveSpawn } from './spawn.js';
import { fmtTime } from './util.js';

export type KillReason = 'timeout' | 'stall' | 'interrupt' | 'quit' | 'force';

export interface SessionOpts {
  replacementEnv?: NodeJS.ProcessEnv;
  spec: SpawnSpec;
  provider: Provider;
  cwd: string;
  timeoutMs: number;
  /** 0 disables stall detection. */
  idleTimeoutMs: number;
  sinks: RunSinks;
  liveMaxChars: number;
  logMaxChars: number;
  color: boolean;
  /** Set false to keep stdout quiet (tests). */
  live?: boolean;
  /** Called for every parsed normalized event (used by the daemon to mirror stream events to SQLite). */
  onEvent?: (ev: NormalizedEvent) => void;
  /** Called once when the child process is spawned (records child_pid for crash cleanup). */
  onSpawn?: (pid: number) => void;
}

export interface SessionOutcome {
  result: ResultEvent;
  sessionId?: string;
  model?: string;
  /** All assistant text, in order. The result block is searched here when the result text lacks it. */
  allText: string;
  costUsd?: number;
  /** Token usage reported by the provider for this session, when it reports any. */
  usage?: TokenUsage;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stalled: boolean;
  interrupted: boolean;
  spawnError?: string;
  shutdownError?: string;
  stderrTail: string;
  durationMs: number;
  hints: ClassifyHints;
  sawResult: boolean;
  sawError: boolean;
}

export interface Session {
  pid?: number;
  done: Promise<SessionOutcome>;
  kill(reason: KillReason): void;
}

const STDERR_RING_BYTES = 2048;
const KILL_GRACE_MS = 10_000;
/**
 * A deliberate "quit now" waits only briefly for the provider to flush before the whole tree is
 * forced down, so choosing to quit tears the session down right away instead of lingering for the
 * full interrupt grace.
 */
const QUIT_GRACE_MS = 1_500;

/**
 * Spawn one agent process and stream its NDJSON. stdout and stderr are read on separate pipes so the
 * .jsonl stays pure NDJSON; the child gets its own process group so the whole tree can be killed.
 */
export function startSession(o: SessionOpts): Session {
  const t0 = Date.now();
  const parser = o.provider.createParser();
  const detached = process.platform !== 'win32';
  const flags = { timedOut: false, stalled: false, interrupted: false };
  let spawnError: string | undefined;
  let sessionId: string | undefined;
  let model: string | undefined;
  let costUsd: number | undefined;
  let usage: TokenUsage | undefined;
  let result: ResultEvent | undefined;
  let sawError = false;
  const texts: string[] = [];
  let stderrTail = '';

  let child: ChildProcess;
  try {
    const env = o.replacementEnv ?? { ...process.env, ...(o.spec.env ?? {}) };
    const launch = resolveSpawn(o.spec.bin, o.spec.args, { env, cwd: o.cwd });
    child = spawn(launch.command, launch.args, {
      cwd: o.cwd,
      windowsHide:true,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached,
      env,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
  } catch (e) {
    // Some launch failures (notably ENAMETOOLONG on Windows) are thrown synchronously by spawn()
    // instead of emitting 'error'. Contain them so one bad launch cannot abort the whole run.
    const spawnError = e instanceof Error ? e.message : String(e);
    const result: ResultEvent = { kind: 'result', ok: false, text: '', errorSubtype: 'spawn_error', synthesized: true };
    const outcome: SessionOutcome = {
      result, allText: '', costUsd: undefined, exitCode: null, signal: null,
      timedOut: false, stalled: false, interrupted: false, spawnError, stderrTail: '',
      durationMs: Date.now() - t0, hints: parser.hints(), sawResult: false, sawError: false,
    };
    const line = `${fmtTime()} [error] could not start provider: ${spawnError}`;
    if (o.live !== false) process.stdout.write(`${line}\n`);
    o.sinks.log.write(redact(`${line}\n`));
    return { done: Promise.resolve(outcome), kill: () => {} };
  }
  const pid = child.pid;
  if (pid !== undefined) { try { o.onSpawn?.(pid); } catch { /* observers must not break spawning */ } }

  let windowsTree: ReturnType<typeof terminateWindowsTree> | undefined;
  const signalTree = (sig: NodeJS.Signals) => {
    if (process.platform === 'win32') {
      if (pid !== undefined && !windowsTree && child.exitCode === null && child.signalCode === null) {
        windowsTree = terminateWindowsTree(pid);
        if (windowsTree.error) {
          try { child.kill(); } catch { /* report unverified shutdown via the outcome */ }
        }
      }
      return;
    }
    try {
      if (detached && pid) process.kill(-pid, sig);
      else child.kill(sig);
    } catch {
      try { child.kill(sig); } catch { /* already gone */ }
    }
  };

  let killTimer: NodeJS.Timeout | undefined;
  let killRequested = false;
  const kill = (reason: KillReason) => {
    if (reason === 'force') {
      flags.interrupted = true;
      // Second Ctrl-C: kill the whole tree immediately, no grace period. Signal the process group
      // even if the leader already exited, so descendants cannot survive an interrupted session.
      killRequested = true;
      signalTree('SIGKILL');
      return;
    }
    if (reason === 'timeout') flags.timedOut = true;
    else if (reason === 'stall') flags.stalled = true;
    else flags.interrupted = true;
    killRequested = true;
    signalTree('SIGTERM');
    if (!killTimer) {
      const grace = reason === 'quit' ? QUIT_GRACE_MS : KILL_GRACE_MS;
      killTimer = setTimeout(() => { signalTree('SIGKILL'); }, grace);
    }
  };

  const wall = setTimeout(() => kill('timeout'), o.timeoutMs);
  let idle: NodeJS.Timeout | undefined;
  const resetIdle = () => {
    if (idle) clearTimeout(idle);
    if (o.idleTimeoutMs > 0) idle = setTimeout(() => kill('stall'), o.idleTimeoutMs);
  };
  resetIdle();

  const emit = (ev: NormalizedEvent) => {
    switch (ev.kind) {
      case 'init': sessionId = ev.sessionId || sessionId; model = ev.model ?? model; break;
      case 'text': texts.push(ev.text); break;
      case 'error': sawError = true; break;
      case 'result':
        result = ev;
        sessionId = ev.sessionId ?? sessionId;
        if (ev.costUsd !== undefined) costUsd = ev.costUsd;
        if (ev.usage !== undefined) usage = ev.usage;
        break;
      default: break;
    }
    const ts = fmtTime();
    if (o.live !== false) {
      const live = renderEvent(ev, { maxChars: o.liveMaxChars, color: o.color });
      if (live) process.stdout.write(`${ts} ${live}\n`);
    }
    const full = renderEvent(ev, { maxChars: o.logMaxChars, color: false, multiline: true });
    if (full) o.sinks.log.write(redact(`${ts} ${full}\n`));
    try { o.onEvent?.(ev); } catch { /* observers must not break streaming */ }
  };

  child.stdin?.on('error', () => { /* EPIPE when the child does not read stdin */ });
  try { child.stdin?.end(o.spec.stdinPayload ?? ''); } catch { /* already closed */ }

  // Interfaces are created up front so a spawn failure can close them; a readline iterator over a
  // destroyed stream would otherwise never finish and the session promise would hang.
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  const rlOut = child.stdout ? createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false }) : undefined;
  const rlErr = child.stderr ? createInterface({ input: child.stderr, crlfDelay: Infinity, terminal: false }) : undefined;

  const readStdout = async () => {
    if (!rlOut) return;
    for await (const line of rlOut) {
      resetIdle();
      try { o.sinks.jsonl.write(redact(`${line}\n`)); } catch { /* logging must never stop the read */ }
      if (!line.trim()) continue;
      // A provider parser or renderer that throws on one malformed line must not stop reading: the
      // child would block on a full stdout pipe and the session would hang until the wall timeout.
      let events: NormalizedEvent[];
      try {
        events = line.trimStart().startsWith('{') ? parser.parse(line) : [{ kind: 'raw', text: line, stream: 'stdout' } satisfies NormalizedEvent];
      } catch {
        events = [{ kind: 'raw', text: line, stream: 'stdout' } satisfies NormalizedEvent];
      }
      for (const ev of events) { try { emit(ev); } catch { /* one bad event must not end the session */ } }
    }
  };

  const readStderr = async () => {
    if (!rlErr) return;
    for await (const line of rlErr) {
      resetIdle();
      if (!line.trim()) continue;
      stderrTail = `${stderrTail}${line}\n`;
      if (stderrTail.length > STDERR_RING_BYTES) stderrTail = stderrTail.slice(-STDERR_RING_BYTES);
      try { emit({ kind: 'raw', text: line, stream: 'stderr' }); } catch { /* as above */ }
    }
  };

  const closed = new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(); } };
    child.once('close', finish);
    child.once('error', (e) => {
      spawnError = e.message;
      rlOut?.close();
      rlErr?.close();
      child.stdout?.destroy();
      child.stderr?.destroy();
      // 'close' does not always follow a spawn failure. (Not unref'd: it may be the only thing keeping the loop alive.)
      setTimeout(finish, 50);
    });
  });

  const done = (async (): Promise<SessionOutcome> => {
    await Promise.all([readStdout().catch(() => {}), readStderr().catch(() => {}), closed]);
    clearTimeout(wall);
    if (idle) clearTimeout(idle);
    if (killTimer) clearTimeout(killTimer);
    let shutdownError: string | undefined;
    if (killRequested && pid !== undefined) {
      if (detached) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* confirm absence below */ }
      }
      try {
        if (!detached && !windowsTree) throw new Error('Provider exited before its process tree could be inspected');
        await confirmTreeExit(pid, windowsTree);
      } catch (e) {
        shutdownError = (e as Error).message;
      }
    }
    const exitCode = child.exitCode;
    const signal = child.signalCode;
    const hints = parser.hints();
    if (costUsd === undefined && hints.costUsd !== undefined) costUsd = hints.costUsd;
    if (usage === undefined && hints.usage !== undefined) usage = hints.usage;
    const sawResult = result !== undefined;
    if (!result) {
      result = {
        kind: 'result',
        ok: !parser.requiresResult && exitCode === 0 && !sawError && !flags.timedOut && !flags.stalled && !flags.interrupted && !spawnError,
        text: texts.join('\n'),
        sessionId,
        costUsd,
        errorSubtype: spawnError ? 'spawn_error' : flags.timedOut ? 'timeout' : flags.stalled ? 'stall' : flags.interrupted ? 'interrupted' : exitCode ? `exit_${exitCode}` : signal ?? (parser.requiresResult ? 'missing_result' : undefined),
        synthesized: true,
        ...(usage ? { usage } : {}),
      };
      emit(result);
    }
    return {
      result,
      sessionId,
      model,
      allText: texts.join('\n'),
      costUsd,
      usage,
      exitCode,
      signal,
      timedOut: flags.timedOut,
      stalled: flags.stalled,
      interrupted: flags.interrupted,
      spawnError,
      shutdownError,
      stderrTail: stderrTail.trim(),
      durationMs: Date.now() - t0,
      hints,
      sawResult,
      sawError,
    };
  })();

  return { pid, done, kill };
}
