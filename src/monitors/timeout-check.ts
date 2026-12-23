import { nowIso } from '../util.js';

export type TimeoutVerdict = 'healthy' | 'kill_and_rerun' | 'block' | 'inconclusive';

export interface ParsedTimeoutVerdict {
  verdict: TimeoutVerdict;
  diagnosis: string;
  raw: string;
}

/** Parse a timeoutCheck LLM response. Any malformed/empty response is `inconclusive`, never a kill. */
export function parseTimeoutVerdict(text: string | undefined): ParsedTimeoutVerdict {
  const raw = (text ?? '').trim();
  if (!raw) return { verdict: 'inconclusive', diagnosis: 'empty timeoutCheck response', raw };
  // JSON object response, possibly inside a fenced block.
  const jsonCandidate = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (jsonCandidate.startsWith('{')) {
    try {
      const parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
      const rawVerdict = typeof parsed.verdict === 'string' ? parsed.verdict : typeof parsed.action === 'string' ? parsed.action : '';
      const verdict = normalizeVerdict(rawVerdict);
      if (verdict) {
        const diagnosis = typeof parsed.diagnosis === 'string'
          ? parsed.diagnosis
          : typeof parsed.reason === 'string' ? parsed.reason : '';
        return { verdict, diagnosis, raw };
      }
    } catch { /* fall through to line parsing */ }
  }
  const re = /^\s*(?:VERDICT|ACTION|STATUS)\s*:\s*([A-Za-z_-]+)\s*$/gim;
  const matches = [...raw.matchAll(re)];
  const last = matches[matches.length - 1];
  if (!last) return { verdict: 'inconclusive', diagnosis: 'timeoutCheck response had no parseable verdict', raw };
  const verdict = normalizeVerdict(last[1]);
  if (!verdict) return { verdict: 'inconclusive', diagnosis: `unrecognised timeoutCheck verdict "${last[1]}"`, raw };
  const diagnosisMatch = /^\s*DIAGNOSIS\s*:\s*(.+)$/gim.exec(raw);
  const diagnosis = diagnosisMatch ? diagnosisMatch[1].trim() : raw.split(/\r?\n/).filter((l) => l.trim() && !/^\s*(VERDICT|ACTION|STATUS)\s*:/i.test(l)).join(' ').trim();
  return { verdict, diagnosis, raw };
}

function normalizeVerdict(raw: string): TimeoutVerdict | undefined {
  const v = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (v === 'healthy' || v === 'ok' || v === 'continue') return 'healthy';
  if (v === 'kill_and_rerun' || v === 'kill_rerun' || v === 'rerun' || v === 'kill') return 'kill_and_rerun';
  if (v === 'block' || v === 'blocked' || v === 'stop') return 'block';
  if (v === 'inconclusive') return 'inconclusive';
  return undefined;
}

export interface CheckVerdictEnvelope {
  session_id: string;
  check_seq: number;
  verdict: TimeoutVerdict;
  diagnosis: string;
  raw?: string;
  at?: string;
}

export interface ActiveSessionFence {
  id: string;
  isRunning: boolean;
  currentCheckSeq: number;
  lastAppliedCheckSeq: number;
}

export interface FenceResult {
  ok: boolean;
  reason?: 'stale_session' | 'not_running' | 'stale_seq' | 'duplicate_or_out_of_order_seq';
}

/**
 * Strict `(session_id, check_seq)` verdict fence. All four conditions must hold before acting on a
 * verdict: same active session, session still running, seq equals the current check seq, and seq is
 * strictly newer than the last applied check seq.
 */
export function validateVerdictFence(active: ActiveSessionFence, check: Pick<CheckVerdictEnvelope, 'session_id' | 'check_seq'>): FenceResult {
  if (active.id !== check.session_id) return { ok: false, reason: 'stale_session' };
  if (!active.isRunning) return { ok: false, reason: 'not_running' };
  if (check.check_seq !== active.currentCheckSeq) return { ok: false, reason: 'stale_seq' };
  if (!(check.check_seq > active.lastAppliedCheckSeq)) return { ok: false, reason: 'duplicate_or_out_of_order_seq' };
  return { ok: true };
}

/** Validate and advance the fence atomically. Late/duplicate/out-of-order verdicts are discarded. */
export function applyVerdictFence(active: ActiveSessionFence, check: Pick<CheckVerdictEnvelope, 'session_id' | 'check_seq'>): FenceResult {
  const result = validateVerdictFence(active, check);
  if (result.ok) active.lastAppliedCheckSeq = check.check_seq;
  return result;
}

export interface TimeoutCheckMonitorOptions {
  initialDelayMin: number;
  intervalMin: number;
  timeoutMin: number;
  maxRerunsOnKill?: number;
  /** Runs one read-only LLM health check. A rejection/timeout is treated as inconclusive. */
  runCheck: (req: { sessionId: string; checkSeq: number; evidence: string }) => Promise<{ ok: boolean; text: string; error?: string }>;
  /** Build the bounded read-only evidence snapshot for this check. */
  buildEvidence: () => Promise<string> | string;
  /** Called only for verdicts that pass the strict fence. */
  onVerdict: (check: CheckVerdictEnvelope, parsed: ParsedTimeoutVerdict) => Promise<void> | void;
  /** Called for inconclusive checks (logged; after 2 consecutive, watch alert). */
  onInconclusive?: (check: CheckVerdictEnvelope, parsed: ParsedTimeoutVerdict) => Promise<void> | void;
  /** Injectable timer functions for tests. */
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

/**
 * Non-overlapping timeoutCheck scheduler. The next interval timer is armed only after the current
 * check settles; at most one check is ever in flight per session.
 */
export class TimeoutCheckMonitor {
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight = false;
  private pending?: Promise<boolean>;
  private stopped = true;
  private sessionId?: string;
  private checkSeq = 0;
  private lastAppliedCheckSeq = 0;
  private consecutiveInconclusive = 0;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;

  constructor(private readonly opts: TimeoutCheckMonitorOptions) {
    this.setTimeoutFn = opts.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = opts.clearTimeoutFn ?? clearTimeout;
  }

  get activeSessionId(): string | undefined { return this.sessionId; }
  get isInFlight(): boolean { return this.inFlight; }
  get currentSeq(): number { return this.checkSeq; }
  get lastAppliedSeq(): number { return this.lastAppliedCheckSeq; }
  get inconclusiveStreak(): number { return this.consecutiveInconclusive; }

  start(sessionId: string): void {
    this.stop();
    this.sessionId = sessionId;
    this.checkSeq = 0;
    this.lastAppliedCheckSeq = 0;
    this.consecutiveInconclusive = 0;
    this.stopped = false;
    this.arm(Math.max(0, this.opts.initialDelayMin * 60_000));
  }

  stop(): void {
    this.stopped = true;
    this.sessionId = undefined;
    if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = undefined; }
  }

  /** Pause/resume timers during flex waits without losing session fencing state. */
  pause(): void {
    if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = undefined; }
  }

  resume(): void {
    if (!this.stopped && this.sessionId && !this.inFlight && !this.timer) {
      this.arm(Math.max(0, this.opts.intervalMin * 60_000));
    }
  }

  private arm(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) this.clearTimeoutFn(this.timer);
    this.timer = this.setTimeoutFn(() => { this.timer = undefined; void this.runOnce().catch(() => this.stop()); }, delayMs);
    (this.timer as { unref?: () => void })?.unref?.();
  }

  /** Trigger one check immediately. Returns false when a check is already in flight (never overlaps). */
  runOnce(): Promise<boolean> {
    if (this.stopped || !this.sessionId || this.inFlight) return Promise.resolve(false);
    this.pending = this.check(this.sessionId);
    return this.pending;
  }

  async drain(): Promise<void> {
    await this.pending;
  }

  private async check(sessionId: string): Promise<boolean> {
    this.inFlight = true;
    const checkSeq = ++this.checkSeq;
    let envelope: CheckVerdictEnvelope;
    try {
      const evidence = await this.opts.buildEvidence();
      if (this.stopped || this.sessionId !== sessionId) return false;
      let text = '';
      let ok = false;
      try {
        const res = await this.opts.runCheck({ sessionId, checkSeq, evidence });
        ok = res.ok;
        text = res.text;
      } catch (e) {
        ok = false;
        text = (e as Error).message;
      }
      if (this.stopped || this.sessionId !== sessionId) return false;
      const parsed = ok
        ? parseTimeoutVerdict(text)
        : { verdict: 'inconclusive' as TimeoutVerdict, diagnosis: `timeoutCheck session failed: ${text || 'unknown error'}`, raw: text };
      envelope = {
        session_id: sessionId,
        check_seq: checkSeq,
        verdict: parsed.verdict,
        diagnosis: parsed.diagnosis,
        raw: parsed.raw,
        at: nowIso(),
      };
      if (parsed.verdict === 'inconclusive') {
        this.consecutiveInconclusive += 1;
        await this.opts.onInconclusive?.(envelope, parsed);
      } else {
        this.consecutiveInconclusive = 0;
      }
      const active: ActiveSessionFence = {
        id: sessionId,
        isRunning: this.sessionId === sessionId && !this.stopped,
        currentCheckSeq: this.checkSeq,
        lastAppliedCheckSeq: this.lastAppliedCheckSeq,
      };
      const fence = applyVerdictFence(active, envelope);
      if (fence.ok) {
        this.lastAppliedCheckSeq = active.lastAppliedCheckSeq;
        if (parsed.verdict !== 'inconclusive') await this.opts.onVerdict(envelope, parsed);
      }
    } finally {
      this.inFlight = false;
      if (!this.stopped && this.sessionId) this.arm(Math.max(0, this.opts.intervalMin * 60_000));
    }
    return true;
  }
}

export interface KillAndRerunOptions {
  diagnosis: string;
  priorReruns: number;
  blockOnly?: boolean;
  maxReruns: number;
  /** Capture a safety checkpoint of dirty worktree changes. */
  checkpoint: () => Promise<string | undefined> | string | undefined;
  /** Signal the child process tree. */
  kill: () => void;
  /** Await full process exit and closed stdio pipes. */
  awaitExit: () => Promise<void>;
  /** Record the diagnosis + checkpoint ref in SQLite knowledge_notes. */
  recordDiagnosis: (input: { diagnosis: string; checkpointRef?: string }) => Promise<void> | void;
  /** Spawn the fresh rerun; must only be invoked after awaitExit resolves. */
  rerun: () => Promise<void> | void;
  /** Mark the task blocked when max reruns are exhausted. */
  block: (reason: string) => Promise<void> | void;
}

export interface KillAndRerunResult {
  action: 'rerun' | 'blocked';
  checkpointRef?: string;
}

/**
 * Safe kill_and_rerun: checkpoint dirty worktree -> kill full process tree -> await complete exit
 * (zero overlap) -> record timeout_diagnosis -> spawn fresh rerun, bounded by maxRerunsOnKill.
 */
export async function performKillAndRerun(opts: KillAndRerunOptions): Promise<KillAndRerunResult> {
  // Never terminate a session unless dirty work has been durably preserved first.
  const checkpointRef = await opts.checkpoint();
  if (!checkpointRef) {
    const reason = `timeoutCheck could not preserve worktree work before kill; refusing to terminate session: ${opts.diagnosis}`;
    await opts.block(reason);
    return { action: 'blocked' };
  }
  try {
    opts.kill();
    await opts.awaitExit();
  } catch (e) {
    const detail = (e as Error).message;
    await opts.recordDiagnosis({ diagnosis: `${opts.diagnosis} (process-tree shutdown unverified: ${detail})`, checkpointRef });
    await opts.block(`timeoutCheck could not verify process-tree shutdown; refusing to rerun: ${detail}`);
    return { action: 'blocked', checkpointRef };
  }
  await opts.recordDiagnosis({ diagnosis: opts.diagnosis, checkpointRef });
  if (opts.blockOnly) {
    await opts.block(`timeoutCheck block: ${opts.diagnosis}`);
    return { action: 'blocked', checkpointRef };
  }
  if (opts.priorReruns >= opts.maxReruns) {
    const reason = `timeoutCheck maxRerunsOnKill (${opts.maxReruns}) reached: ${opts.diagnosis}`;
    await opts.block(reason);
    return { action: 'blocked', checkpointRef };
  }
  await opts.rerun();
  return { action: 'rerun', checkpointRef };
}
