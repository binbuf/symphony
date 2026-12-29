import { closeSync, existsSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import type { Paths } from '../paths.js';
import { dirname, join } from 'node:path';
import { currentBranch } from '../git.js';
import { UsageError, ensureDir, nowIso } from '../util.js';

export interface DaemonLock {
  runId: string;
  pid: number;
  taskSet: string;
  startedAt: string;
}

export function assertControllerRoot(paths: Paths): void {
  for (let p = paths.root; ; p = dirname(p)) {
    const dotGit = lstatSync(join(p, '.git'), { throwIfNoEntry: false });
    if (dotGit) {
      if (existsSync(join(dirname(p), '.symphony-pilot')) || (dotGit.isFile() && currentBranch(p).startsWith('symphony/pilot/'))) {
        throw new UsageError('Cannot start a controller from a managed worktree');
      }
      return;
    }
    if (p === dirname(p)) return;
  }
}

export function assertControllerLock(paths: Paths, taskSet?: string): void {
  const lock = readDaemonLock(paths);
  if (!lock || lock.pid !== process.pid || (taskSet && lock.taskSet !== taskSet)) {
    throw new UsageError('Workspace operation requires the controller lock');
  }
}

export interface RecoveryLock {
  pid: number;
  startedAt: string;
}

function validPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

/** Unknown liveness is never evidence that a lock can be reclaimed. */
export function pidAlive(pid: number): boolean {
  if (!validPid(pid)) throw new UsageError(`Invalid process ID ${pid}; cannot verify ownership`, 4);
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw new UsageError(`Cannot verify process ${pid}: ${code ?? e}`, 4);
  }
}

export function readDaemonLock(paths: Paths): DaemonLock | undefined {
  if (!existsSync(paths.daemonLock)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(paths.daemonLock, 'utf8')) as Partial<DaemonLock>;
    if (!validPid(raw.pid) || typeof raw.runId !== 'string' || !raw.runId.trim()) return undefined;
    return {
      runId: raw.runId,
      pid: raw.pid,
      taskSet: typeof raw.taskSet === 'string' ? raw.taskSet : 'default',
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : nowIso(),
    };
  } catch {
    return undefined;
  }
}

export function readRecoveryLock(paths: Paths): RecoveryLock | undefined {
  if (!existsSync(paths.recoveryLock)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(paths.recoveryLock, 'utf8')) as Partial<RecoveryLock>;
    if (!validPid(raw.pid)) return undefined;
    return { pid: raw.pid, startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : nowIso() };
  } catch {
    return undefined;
  }
}

/** Atomically create a lock file with O_CREAT | O_EXCL. Returns false on EEXIST. */
function createExclusive(file: string, content: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  return true;
}

function unlinkIfExists(file: string): void {
  try { unlinkSync(file); } catch { /* already gone */ }
}

export interface AcquireLockOptions {
  /** Called after a confirmed-dead owner is detected and before its lock is replaced. */
  onDeadOwner?: (lock: DaemonLock) => void;
  /** Heartbeat age (ms) for diagnostics; never used to reclaim a live PID. */
  heartbeatAgeMs?: number;
}

export interface AcquireLockResult {
  lock: DaemonLock;
  recovered?: DaemonLock;
  staleLockFile?: string;
}

function liveOwnerError(lock: DaemonLock, heartbeatAgeMs?: number): UsageError {
  const age = heartbeatAgeMs !== undefined ? `, heartbeat age ${Math.round(heartbeatAgeMs / 1000)}s` : '';
  return new UsageError(
    `another symphony daemon owns this checkout (run ${lock.runId}, pid ${lock.pid}, task set ${lock.taskSet}${age}). Inspect with \`symphony status\` or stop it explicitly with \`symphony stop --force\`; a live PID lock is never auto-reclaimed.`,
    4,
  );
}

function ambiguousLockError(paths: Paths): UsageError {
  return new UsageError(
    `daemon lock ${paths.daemonLock} exists but is malformed or partially written; ownership is ambiguous and will not be auto-reclaimed. Confirm no symphony daemon is running, then remove the lock file manually.`,
    4,
  );
}

/**
 * Acquire the single-checkout daemon lock. Live PIDs are never auto-reclaimed (even with a stale
 * heartbeat). A confirmed-dead owner is recovered under a separate exclusive recovery lock, with the
 * original lock re-read and revalidated before replacement.
 */
export function acquireDaemonLock(paths: Paths, info: Omit<DaemonLock, 'startedAt'> & { startedAt?: string }, opts: AcquireLockOptions = {}): AcquireLockResult {
  assertControllerRoot(paths);
  ensureDir(paths.symphony);
  const next: DaemonLock = { ...info, startedAt: info.startedAt ?? nowIso() };
  const content = `${JSON.stringify(next, null, 2)}\n`;

  for (let attempt = 0; attempt < 3; attempt++) {
    if (createExclusive(paths.daemonLock, content)) {
      return { lock: next };
    }
    const existing = readDaemonLock(paths);
    if (!existing) {
      // Never reclaim a lock we cannot parse: an empty or partially written lock may belong to a
      // launcher that has created the file but not yet written its owner metadata.
      if (existsSync(paths.daemonLock)) throw ambiguousLockError(paths);
      // The lock vanished between EEXIST and the read; retry the atomic create.
      continue;
    }
    if (pidAlive(existing.pid)) {
      throw liveOwnerError(existing, opts.heartbeatAgeMs);
    }
    return recoverStaleDaemonLock(paths, next, existing, opts);
  }
  throw new UsageError(`could not acquire daemon lock ${paths.daemonLock}; another launcher is contending for it.`, 4);
}

/**
 * Serialized confirmed-dead-PID recovery. Callers must have already confirmed the owner PID is dead
 * (or pass the expected dead lock). Two concurrent launchers cannot both recover: the second sees a
 * live recovery-lock PID and exits 4; a dead recovery lock is cleared only on confirmed ESRCH.
 */
export function recoverStaleDaemonLock(
  paths: Paths,
  next: DaemonLock,
  expectedDead: DaemonLock | undefined,
  opts: AcquireLockOptions = {},
): AcquireLockResult {
  ensureDir(paths.symphony);
  const recoveryContent = `${JSON.stringify({ pid: process.pid, startedAt: nowIso() } satisfies RecoveryLock)}\n`;
  let acquired = false;
  for (let attempt = 0; attempt < 3 && !acquired; attempt++) {
    if (createExclusive(paths.recoveryLock, recoveryContent)) {
      acquired = true;
      break;
    }
    const held = readRecoveryLock(paths);
    if (!held) {
      if (!existsSync(paths.recoveryLock)) continue;
      throw new UsageError(`Malformed or partial recovery lock ${paths.recoveryLock}; cannot establish ownership.`, 4);
    }
    if (pidAlive(held.pid)) {
      throw new UsageError(
        `another launcher (pid ${held.pid}, since ${held.startedAt}) is currently recovering the stale daemon lock; retry shortly.`,
        4,
      );
    }
    // Confirmed dead recovery owner (ESRCH): clear and retry the atomic create.
    const confirmed = readRecoveryLock(paths);
    if (!confirmed || confirmed.pid !== held.pid || confirmed.startedAt !== held.startedAt) continue;
    unlinkIfExists(paths.recoveryLock);
  }
  if (!acquired) {
    throw new UsageError('could not acquire the daemon recovery lock; another launcher is still recovering.', 4);
  }

  let staleLockFile: string | undefined;
  try {
    // Re-read inside the recovery lock and revalidate ownership.
    const current = readDaemonLock(paths);
    if (current) {
      if (pidAlive(current.pid)) throw liveOwnerError(current);
      if (expectedDead && (current.runId !== expectedDead.runId || current.pid !== expectedDead.pid)) {
        throw new UsageError(
          `daemon lock owner changed during recovery (expected run ${expectedDead.runId} pid ${expectedDead.pid}, found run ${current.runId} pid ${current.pid}); refusing to clobber it.`,
          4,
        );
      }
      opts.onDeadOwner?.(current);
      staleLockFile = `${paths.daemonLock}.stale-${Date.now()}`;
      renameSync(paths.daemonLock, staleLockFile);
    } else if (existsSync(paths.daemonLock)) {
      // A malformed/half-written lock cannot prove owner death; fail closed instead of clobbering it.
      throw ambiguousLockError(paths);
    } else if (expectedDead) {
      // Lock vanished between the first read and recovery; proceed with a clean atomic create.
      opts.onDeadOwner?.(expectedDead);
    }
    const content = `${JSON.stringify(next, null, 2)}\n`;
    if (!createExclusive(paths.daemonLock, content)) {
      const winner = readDaemonLock(paths);
      if (winner) throw liveOwnerError(winner);
      throw new UsageError('daemon lock was created by another launcher during recovery.', 4);
    }
    return { lock: next, recovered: current ?? expectedDead, staleLockFile };
  } finally {
    const held = readRecoveryLock(paths);
    if (held && held.pid === process.pid) unlinkIfExists(paths.recoveryLock);
  }
}

/** Release the daemon lock only when this process owns it. */
export function releaseDaemonLock(paths: Paths, runId?: string): boolean {
  const current = readDaemonLock(paths);
  if (!current) return false;
  if (current.pid !== process.pid) return false;
  if (runId && current.runId !== runId) return false;
  unlinkIfExists(paths.daemonLock);
  return true;
}
