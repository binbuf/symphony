import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, existsSync, fsyncSync, mkdtempSync, openSync,
  readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { UsageError } from './util.js';

export interface GitResult { code: number; stdout: string; stderr: string }

export function gitWithEnv(root: string, args: string[], env: NodeJS.ProcessEnv, input?: string): GitResult {
  const r = spawnSync('git', ['-C', root, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, ...env },
    ...(input !== undefined ? { input } : {}),
  });
  const stdout = r.stdout ?? '';
  return { code: r.status ?? (r.error ? 127 : 1), stdout: stdout.includes('\0') ? stdout : stdout.trim(), stderr: (r.stderr ?? r.error?.message ?? '').trim() };
}

export function git(root: string, args: string[]): GitResult {
  return gitWithEnv(root, args, {});
}

export function gitAvailable(): boolean {
  return spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide:true }).status === 0;
}

export function gitToplevel(root: string): string | undefined {
  const r = git(root, ['rev-parse', '--show-toplevel']);
  return r.code === 0 ? r.stdout : undefined;
}

/** Current HEAD commit hash, or undefined on an unborn branch (or outside a repo). */
export function headSha(root: string): string | undefined {
  const r = git(root, ['rev-parse', 'HEAD']);
  return r.code === 0 && r.stdout ? r.stdout : undefined;
}

/**
 * Resolve a user-supplied git ref (e.g. `HEAD`, branch name, tag, or commit/tree SHA) to an
 * immutable 40+ char hex SHA. Resolves commits/tags via `^{commit}` first, falling back to
 * `^{tree}` (e.g. `EMPTY_TREE_SHA`). Returns undefined when the ref is empty or invalid.
 */
export function resolveBaselineRef(root: string, ref: string): string | undefined {
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  const commitRes = git(root, ['rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`]);
  if (commitRes.code === 0 && /^[0-9a-f]{40,}$/i.test(commitRes.stdout)) return commitRes.stdout;
  const treeRes = git(root, ['rev-parse', '--verify', '--quiet', `${trimmed}^{tree}`]);
  if (treeRes.code === 0 && /^[0-9a-f]{40,}$/i.test(treeRes.stdout)) return treeRes.stdout;
  return undefined;
}

/** Current branch name; works on an unborn branch (before the first commit) and reports detached HEAD. */
export function currentBranch(root: string): string {
  const sym = git(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (sym.code === 0 && sym.stdout) return sym.stdout;
  const r = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return r.code === 0 ? r.stdout : '(no branch)';
}

export function dirtyFiles(root: string): string[] {
  const r = spawnSync('git', ['-C', root, '-c', 'core.quotePath=false', 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout) return [];
  return r.stdout.replace(/\r\n/g, '\n').split('\n').filter((line) => line.length > 0);
}

/**
 * Return file-level dirty paths (staged, unstaged, or untracked) excluding harness files
 * (`.symphony/`, `.stop`) and any paths covered by `protectedPaths`.
 */
export function nonProtectedDirtyFiles(root: string, protectedPaths: string[]): string[] {
  const norm = normalizeRelPaths(protectedPaths);
  const isProtected = (file: string) => norm.some((p) => file === p || file.startsWith(`${p}/`));
  const out = new Set<string>();
  for (const line of dirtyFiles(root)) {
    const raw = line.slice(3).trim();
    const parts = raw.includes(' -> ') ? raw.split(' -> ') : [raw];
    for (const part of parts) {
      const f = part.trim().replace(/^"|"$/g, '').replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '');
      if (!f || f === '.symphony' || f.startsWith('.symphony/') || f === '.stop') continue;
      if (!isProtected(f)) out.add(f);
    }
  }
  return [...out].sort();
}

/** Untracked files that are not already ignored (relative to `root`, forward slashes). */
export function untrackedFiles(root: string): string[] {
  const r = git(root, ['ls-files', '--others', '--exclude-standard']);
  return r.code === 0 && r.stdout ? r.stdout.split('\n').filter(Boolean).map((f) => f.replace(/\\/g, '/')) : [];
}

export interface WorktreeRevision {
  /** Tree hash of the full worktree: tracked edits and untracked, non-ignored files. */
  tree: string;
  /** HEAD at snapshot time, when the repository has one. */
  commit?: string;
  /** Whether the worktree differed from HEAD at snapshot time. */
  dirty: boolean;
}

/** Git's canonical empty tree. Used as the base when a task starts in a repository with no commits. */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * A stable identity for "the implementation currently in the worktree". Unlike a commit SHA, this
 * includes uncommitted edits and untracked files, so acceptance evidence can be tied to the exact
 * content it evaluated. The snapshot is built in a temporary index and never changes the real index
 * or working tree. `.symphony/` is harness state, not implementation, and is excluded.
 */
/**
 * Stage the current worktree into an isolated index, excluding harness-owned paths. `git add -A`
 * without a pathspec is used deliberately: an explicit `:(exclude)` pathspec still trips Git's
 * "ignored paths" error in repositories whose .gitignore lists .symphony/. Excluded paths are removed
 * from the temporary index afterwards instead.
 */
function normalizeRelPaths(paths: string[] | undefined): string[] {
  return [...new Set((paths ?? [])
    .map((p) => p.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, ''))
    .filter(Boolean))];
}

function stageWorktree(root: string, dir: string, exclude: string[], opts: { preserveHeadFor?: string[] } = {}): boolean {
  const env = { GIT_INDEX_FILE: join(dir, 'index') };
  // Start from HEAD so tracked files which now match ignore rules remain tracked.
  const head = headSha(root);
  if (!head) {
    const branch = git(root, ['symbolic-ref', '-q', 'HEAD']);
    if (branch.code !== 0 || git(root, ['show-ref', '--verify', '--quiet', branch.stdout]).code !== 1) return false;
  }
  if (gitWithEnv(root, ['read-tree', head ?? '--empty'], env).code !== 0) return false;
  if (gitWithEnv(root, ['add', '-A'], env).code !== 0) return false;
  const paths = normalizeRelPaths(['.symphony', '.stop', ...exclude]);
  if (paths.length) {
    if (gitWithEnv(root, ['rm', '-r', '--cached', '--ignore-unmatch', '--', ...paths], env).code !== 0) return false;
  }
  // For protected human-authored paths, keep HEAD's exact tracked blobs (never deleting tracked
  // planning docs and never sweeping in dirty/uncommitted operator edits).
  const preserve = normalizeRelPaths(opts.preserveHeadFor);
  if (preserve.length) {
    if (gitWithEnv(root, ['rm', '-r', '--cached', '--ignore-unmatch', '--', ...preserve], env).code !== 0) return false;
    if (head) {
      const listed = git(root, ['-c', 'core.quotePath=false', 'ls-tree', '-r', head, '--', ...preserve]);
      if (listed.code !== 0) return false;
      if (listed.stdout) {
        const upd = gitWithEnv(root, ['update-index', '--index-info'], env, `${listed.stdout}\n`);
        if (upd.code !== 0) return false;
      }
    }
  }
  return true;
}

export function worktreeRevision(root: string, exclude: string[] = []): WorktreeRevision | undefined {
  const commit = headSha(root);
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), 'symphony-tree-'));
    if (!stageWorktree(root, dir, exclude)) return undefined;
    const tree = gitWithEnv(root, ['write-tree'], { GIT_INDEX_FILE: join(dir, 'index') });
    return tree.code === 0 && tree.stdout ? { tree: tree.stdout, commit, dirty: dirtyFiles(root).length > 0 } : undefined;
  } catch {
    return undefined;
  } finally {
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

/**
 * Full commit tree (`commitTreeSha`): preserves HEAD's exact blobs for `preserveHeadFor`
 * (protected human-authored planning docs) while capturing all non-protected worktree changes.
 * Always use this (never the excluded assessment tree) for `commitExactTree` and `HEAD^{tree}`.
 */
export function commitTreeRevision(root: string, preserveHeadFor: string[] = []): WorktreeRevision | undefined {
  const commit = headSha(root);
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), 'symphony-commit-tree-'));
    if (!stageWorktree(root, dir, [], { preserveHeadFor })) return undefined;
    const tree = gitWithEnv(root, ['write-tree'], { GIT_INDEX_FILE: join(dir, 'index') });
    return tree.code === 0 && tree.stdout ? { tree: tree.stdout, commit, dirty: dirtyFiles(root).length > 0 } : undefined;
  } catch {
    return undefined;
  } finally {
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

// ── Protected document snapshots & lock-first atomic index preservation ───────

export interface ProtectedPathEntry {
  exists: boolean;
  worktreeSha256: string | null;
  indexBlobSha: string | null;
  indexMode: string | null;
}

export interface ProtectedSnapshot {
  paths: string[];
  entries: Record<string, ProtectedPathEntry>;
}

function collectFilesUnder(root: string, relTarget: string, out: Set<string>): void {
  const absTarget = join(root, relTarget);
  if (!existsSync(absTarget)) return;
  let st;
  try { st = statSync(absTarget); } catch { return; }
  if (st.isFile()) {
    out.add(relTarget.replace(/\\/g, '/'));
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of readdirSync(absTarget).sort()) {
    if (name === '.git' || name === '.symphony') continue;
    collectFilesUnder(root, `${relTarget}/${name}`, out);
  }
}

function parseStageOutput(stdout: string): Map<string, { mode: string; sha: string; rawLine: string }> {
  const map = new Map<string, { mode: string; sha: string; rawLine: string }>();
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const meta = line.slice(0, tab).trim().split(/\s+/);
    const file = line.slice(tab + 1).replace(/\\/g, '/');
    if (meta.length >= 2 && file) {
      map.set(file, { mode: meta[0], sha: meta[1], rawLine: line });
    }
  }
  return map;
}

/** Capture working-tree hashes AND staged index blobs for all files under `protectedPaths`. */
export function snapshotProtectedDocs(root: string, protectedPaths: string[]): ProtectedSnapshot {
  const norm = normalizeRelPaths(protectedPaths);
  const files = new Set<string>();
  for (const p of norm) collectFilesUnder(root, p, files);
  const stagedMap = norm.length
    ? parseStageOutput(git(root, ['-c', 'core.quotePath=false', 'ls-files', '--stage', '--', ...norm]).stdout)
    : new Map<string, { mode: string; sha: string; rawLine: string }>();
  for (const f of stagedMap.keys()) files.add(f);
  const entries: Record<string, ProtectedPathEntry> = {};
  for (const file of [...files].sort()) {
    const abs = join(root, file);
    let exists = false;
    let worktreeSha256: string | null = null;
    try {
      if (existsSync(abs) && statSync(abs).isFile()) {
        exists = true;
        worktreeSha256 = createHash('sha256').update(readFileSync(abs)).digest('hex');
      }
    } catch { /* ignore */ }
    const staged = stagedMap.get(file);
    entries[file] = {
      exists,
      worktreeSha256,
      indexBlobSha: staged?.sha ?? null,
      indexMode: staged?.mode ?? null,
    };
  }
  return { paths: norm, entries };
}

/** Return sorted relative paths whose worktree content or staged index state changed between snapshots. */
export function diffProtectedSnapshots(before: ProtectedSnapshot, after: ProtectedSnapshot): string[] {
  const keys = new Set([...Object.keys(before.entries), ...Object.keys(after.entries)]);
  const changed: string[] = [];
  for (const k of [...keys].sort()) {
    const a = before.entries[k];
    const b = after.entries[k];
    if (!a || !b
      || a.exists !== b.exists
      || a.worktreeSha256 !== b.worktreeSha256
      || a.indexBlobSha !== b.indexBlobSha
      || a.indexMode !== b.indexMode) {
      changed.push(k);
    }
  }
  return changed;
}

/** Resolve the real Git index path (works in standard repos and git worktrees). */
export function realGitIndexPath(root: string): string {
  const r = git(root, ['rev-parse', '--git-path', 'index']);
  if (r.code !== 0 || !r.stdout) throw new UsageError(`could not resolve git index path: ${r.stderr}`, 4);
  return isAbsolute(r.stdout) ? r.stdout : resolve(root, r.stdout);
}

const INDEX_LOCK_PREFIX = 'SYMPHONY_INDEX_LOCK v1 ';
const INDEX_LOCK_RE = /^SYMPHONY_INDEX_LOCK v1 pid=(\d+) run=([^\s]+)\r?\n?$/;

function pidAliveSimple(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

function isExpectedRefreshDirty(res: GitResult): boolean {
  if (res.code === 0) return true;
  if (res.code !== 1) return false;
  if (/\b(?:fatal|error):/i.test(res.stderr)) return false;
  const lines = res.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.every((l) => /: needs update$/i.test(l));
}

function renameWithRetry(from: string, to: string): void {
  const maxAttempts = process.platform === 'win32' ? 8 : 1;
  let lastErr: unknown;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      lastErr = e;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && i + 1 < maxAttempts) {
        const until = Date.now() + 25 * (i + 1);
        while (Date.now() < until) { /* brief synchronous backoff for transient AV/reader lock */ }
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

export interface AtomicIndexOptions {
  runId?: string;
  /** Test hook: invoked right after lock acquisition + staged read, before swapping the index. */
  onLockHeld?: (lockPath: string) => void;
  /** Test hook: simulate a crash right before atomic rename (leaves sentinel index.lock behind). */
  faultBeforeSwap?: boolean;
}

/**
 * Lock-first crash-safe replacement of `.git/index` that preserves live staged entries for
 * `preserveIndexFor` throughout. Never runs `git reset -q` or `git read-tree` on the real index.
 */
export function atomicReplaceIndexPreserving(
  root: string,
  baseTreeSha: string,
  preserveIndexFor: string[] = [],
  opts: AtomicIndexOptions = {},
): { ok: boolean; error?: string } {
  const preserve = normalizeRelPaths(preserveIndexFor);
  const runId = (opts.runId ?? 'manual').replace(/\s+/g, '_');
  const realIndex = realGitIndexPath(root);
  const lockPath = `${realIndex}.lock`;
  const tmpIndex = join(dirname(realIndex), `index.symphony-${runId}-${process.pid}-${Date.now().toString(36)}.tmp`);

  let lockAcquired = false;
  let fd: number | undefined;
  try {
    // 1. Acquire `<git-dir>/index.lock` FIRST (O_CREAT | O_EXCL) BEFORE reading staged entries.
    try {
      fd = openSync(lockPath, 'wx');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return { ok: false, error: `git index is locked (${lockPath}); refusing to overwrite another process's lock` };
      }
      throw e;
    }
    lockAcquired = true;
    const sentinel = `${INDEX_LOCK_PREFIX}pid=${process.pid} run=${runId}\n`;
    writeSync(fd, sentinel, 0, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    // 2. Capture live staged entries for protected paths INSIDE the held lock.
    const staged = preserve.length
      ? git(root, ['-c', 'core.quotePath=false', 'ls-files', '--stage', '--', ...preserve])
      : { code: 0, stdout: '', stderr: '' };
    if (staged.code !== 0) {
      return { ok: false, error: `git ls-files --stage failed: ${staged.stderr}` };
    }
    opts.onLockHeld?.(lockPath);

    // 3. Build the complete replacement index in a sibling temp file.
    const env = { GIT_INDEX_FILE: tmpIndex };
    const rt = gitWithEnv(root, ['read-tree', baseTreeSha], env);
    if (rt.code !== 0) return { ok: false, error: `git read-tree failed: ${rt.stderr}` };
    if (preserve.length) {
      const rm = gitWithEnv(root, ['rm', '-r', '--cached', '--ignore-unmatch', '--', ...preserve], env);
      if (rm.code !== 0) return { ok: false, error: `git rm --cached failed: ${rm.stderr}` };
      if (staged.stdout) {
        const upd = gitWithEnv(root, ['update-index', '--index-info'], env, `${staged.stdout}\n`);
        if (upd.code !== 0) return { ok: false, error: `git update-index --index-info failed: ${upd.stderr}` };
      }
    }
    // Refresh stat cache in the isolated temp index; exit 1 with `<path>: needs update` is expected
    // whenever intentionally unstaged edits exist on protectedPaths.
    const refresh = gitWithEnv(root, ['update-index', '--unmerged', '--refresh'], env);
    if (!isExpectedRefreshDirty(refresh)) {
      return { ok: false, error: `git update-index --refresh failed (exit ${refresh.code}): ${refresh.stderr || refresh.stdout}` };
    }

    if (opts.faultBeforeSwap) {
      // Test hook: intentionally leave sentinel lockPath + tmpIndex behind to simulate crash before rename.
      lockAcquired = false;
      return { ok: false, error: 'simulated crash before atomic index swap' };
    }

    // Fsync tmpIndex before atomically replacing realIndex.
    const tmpFd = openSync(tmpIndex, 'r+');
    try { fsyncSync(tmpFd); } finally { closeSync(tmpFd); }
    renameWithRetry(tmpIndex, realIndex);
    // Release lock after atomic replacement.
    unlinkSync(lockPath);
    lockAcquired = false;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
    if (!opts.faultBeforeSwap) {
      try { if (existsSync(tmpIndex)) unlinkSync(tmpIndex); } catch { /* ignore */ }
    }
    if (lockAcquired) {
      try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }
}

/**
 * Safely recover a stale `<git-dir>/index.lock` left behind by a crashed Symphony daemon.
 * NEVER removes foreign, empty, Git `DIRC`, or live-PID locks (fails closed with exit 4).
 */
export function reconcileStaleIndexLock(
  root: string,
  isCrashedRun: (runId: string) => boolean,
): { recovered: boolean; runId?: string; pid?: number } {
  const realIndex = realGitIndexPath(root);
  const lockPath = `${realIndex}.lock`;
  if (!existsSync(lockPath)) return { recovered: false };

  let raw: Buffer;
  try { raw = readFileSync(lockPath); }
  catch (e) {
    throw new UsageError(`cannot inspect git index lock ${lockPath}: ${(e as Error).message}`, 4);
  }
  const text = raw.toString('utf8');
  const m = INDEX_LOCK_RE.exec(text);
  if (!m) {
    throw new UsageError(
      `git index lock ${lockPath} exists and does not belong to Symphony (empty, Git DIRC, or foreign process). Confirm no other git process is running, then remove it manually.`,
      4,
    );
  }
  const pid = Number(m[1]);
  const runId = m[2];
  if (pidAliveSimple(pid)) {
    throw new UsageError(
      `git index lock ${lockPath} is held by a live Symphony process (pid ${pid}, run ${runId}); refusing to remove it.`,
      4,
    );
  }
  if (!isCrashedRun(runId)) {
    throw new UsageError(
      `git index lock ${lockPath} references unrecognized run ${runId} (pid ${pid}); refusing to remove it automatically.`,
      4,
    );
  }
  // Re-verify lock content right before unlinking.
  const verify = readFileSync(lockPath, 'utf8');
  if (verify !== text) {
    throw new UsageError(`git index lock ${lockPath} changed during recovery; refusing to remove it.`, 4);
  }
  unlinkSync(lockPath);
  // Clean up any leftover sibling temp index files for the dead run.
  const dir = dirname(realIndex);
  const prefix = `index.symphony-${runId}-`;
  try {
    for (const name of readdirSync(dir)) {
      if (name.startsWith(prefix) && name.endsWith('.tmp')) {
        try { unlinkSync(join(dir, name)); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return { recovered: true, runId, pid };
}

/**
 * Files changed since `base` (or HEAD when no base is given), including untracked, non-ignored
 * files. Paths use forward slashes. Used as evidence by the diff gate.
 */
export function changedFilesSince(root: string, base?: string, exclude: string[] = []): string[] {
  const out = new Set<string>();
  const diff = git(root, ['diff', '--name-only', '--no-color', base && base.trim() ? base.trim() : 'HEAD']);
  if (diff.code === 0 && diff.stdout) {
    for (const file of diff.stdout.split('\n')) {
      const f = file.trim().replace(/\\/g, '/');
      if (f) out.add(f);
    }
  }
  for (const file of untrackedFiles(root)) out.add(file);
  const ex = exclude.map((p) => p.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '')).filter(Boolean);
  const skipped = (file: string): boolean => ex.some((p) => file === p || file.startsWith(`${p}/`));
  return [...out].filter((f) => f !== '.symphony' && !f.startsWith('.symphony/') && !skipped(f)).sort();
}

export interface GitCheckpoint {
  ref: string;
  sha: string;
  tree: string;
}

function checkpointPart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'checkpoint';
}

export function checkpointPrefix(taskId: string, workspaceId?: string): string {
  if (workspaceId !== undefined && !/^[a-f0-9]{32}$/.test(workspaceId)) throw new UsageError('Invalid workspace ID');
  return 'refs/symphony/' + (workspaceId ? 'pilots/' + workspaceId + '/' : '') + 'checkpoints/' + checkpointPart(taskId) + '/';
}

/**
 * Create an immutable snapshot of the full worktree under a namespaced Git ref, without moving HEAD
 * or changing the real index. Unlike a branch, this does not require checkout/merge work; restoring it
 * replaces the worktree contents directly.
 */
export function createCheckpoint(
  root: string,
  taskId: string,
  label: string,
  opts: { exclude?: string[]; preserveHeadFor?: string[]; message?: string; captureIndex?: boolean; workspaceId?: string } = {},
): GitCheckpoint | undefined {
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), 'symphony-checkpoint-'));
    if (!stageWorktree(root, dir, ['.stop', ...(opts.exclude ?? [])], { preserveHeadFor: opts.preserveHeadFor })) return undefined;
    const tree = gitWithEnv(root, ['write-tree'], { GIT_INDEX_FILE: join(dir, 'index') });
    if (tree.code !== 0 || !tree.stdout) return undefined;
    const parent = headSha(root);
    const args = ['-c', 'user.name=symphony', '-c', 'user.email=symphony@localhost', 'commit-tree', tree.stdout];
    if (parent) args.push('-p', parent);
    args.push('-m', opts.message ?? `symphony ${taskId} checkpoint (${label})`);
    const commit = git(root, args);
    if (commit.code !== 0 || !commit.stdout) return undefined;
    const ref = `${checkpointPrefix(taskId, opts.workspaceId)}${checkpointPart(label)}-${Date.now().toString(36)}-${process.pid}`;
    if (opts.captureIndex) {
      // Preserve staged content separately from the worktree so a rollback doesn't
      // silently unstage the operator's edits (or keep a failed worker's staging).
      const index = git(root, ['write-tree']);
      if (index.code !== 0 || git(root, ['update-ref', ref.replace('/checkpoints/', '/indexes/'), index.stdout, '']).code !== 0) return undefined;
    }
    if (git(root, ['update-ref', ref, commit.stdout, '']).code !== 0) return undefined;
    return { ref, sha: commit.stdout, tree: tree.stdout };
  } catch {
    return undefined;
  } finally {
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

export interface RestoreCheckpointOptions {
  /** Human-authored protected paths that must never be overwritten on disk or unstaged in the index. */
  skipPaths?: string[];
  /** Default false: abort restoration if `skipPaths` drifted from `preProtectedSnapshot`. True for explicit `--replan`. */
  allowProtectedDrift?: boolean;
  preProtectedSnapshot?: ProtectedSnapshot;
  runId?: string;
  /**
   * Default false: abort restoration when HEAD moved past the pre-task checkpoint. True only for
   * failed-work isolation: if a worker session committed its work on the expected branch, the
   * advanced commits must be reachable from the `saved` checkpoint (taken at the current HEAD), so
   * rewinding the branch back to the pre-task baseline preserves that work under the saved ref.
   */
  allowHeadAdvance?: boolean;
}

/** Build a tree equal to `baseTree` on non-skipped paths and equal to live disk files on `skipPaths`. */
function overlayWorktreeSkipPaths(root: string, baseTree: string, skipPaths: string[], dir: string): string | undefined {
  const skip = normalizeRelPaths(skipPaths);
  const env = { GIT_INDEX_FILE: join(dir, 'target-index') };
  if (gitWithEnv(root, ['read-tree', baseTree], env).code !== 0) return undefined;
  if (!skip.length) {
    const wt = gitWithEnv(root, ['write-tree'], env);
    return wt.code === 0 && wt.stdout ? wt.stdout : undefined;
  }
  if (gitWithEnv(root, ['rm', '-r', '--cached', '--ignore-unmatch', '--', ...skip], env).code !== 0) return undefined;
  const liveFiles = new Set<string>();
  for (const p of skip) collectFilesUnder(root, p, liveFiles);
  const infoLines: string[] = [];
  for (const file of [...liveFiles].sort()) {
    const abs = join(root, file);
    const hashed = git(root, ['hash-object', '-w', '--', abs]);
    if (hashed.code !== 0 || !hashed.stdout) return undefined;
    let mode = '100644';
    try {
      if (process.platform !== 'win32' && (statSync(abs).mode & 0o111) !== 0) mode = '100755';
    } catch { /* default 100644 */ }
    infoLines.push(`${mode} ${hashed.stdout} 0\t${file}`);
  }
  if (infoLines.length) {
    if (gitWithEnv(root, ['update-index', '--index-info'], env, `${infoLines.join('\n')}\n`).code !== 0) return undefined;
  }
  const wt = gitWithEnv(root, ['write-tree'], env);
  return wt.code === 0 && wt.stdout ? wt.stdout : undefined;
}

/**
 * Replace the worktree with a checkpoint's tree. `.symphony/`, the pause sentinel, and any
 * `skipPaths` (protected human-authored docs) are preserved on disk and in the staged index.
 * Never call this when there may be external edits the harness did not make; the caller is responsible
 * for checking. Returns false when Git refuses or protected drift is disallowed.
 */
export function restoreCheckpoint(
  root: string,
  ref: string,
  saved?: GitCheckpoint,
  expectedBranch?: string,
  opts: RestoreCheckpointOptions = {},
): boolean {
  const skipPaths = normalizeRelPaths(opts.skipPaths);
  if (skipPaths.length && opts.preProtectedSnapshot && !opts.allowProtectedDrift) {
    const live = snapshotProtectedDocs(root, skipPaths);
    if (diffProtectedSnapshots(opts.preProtectedSnapshot, live).length > 0) return false;
  }
  const target = git(root, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (target.code !== 0 || !target.stdout) return false;
  const targetRefTree = git(root, ['rev-parse', `${target.stdout}^{tree}`]);
  if (targetRefTree.code !== 0 || !targetRefTree.stdout) return false;
  const history = git(root, ['rev-list', '--parents', '-1', target.stdout]);
  const parent = history.stdout.split(' ')[1];
  if (history.code !== 0) return false;
  const indexRef = ref.replace('/checkpoints/', '/indexes/');
  const index = git(root, ['rev-parse', '--verify', `${indexRef}^{tree}`]);
  if (saved && (index.code !== 0 || !index.stdout || git(root, ['rev-parse', '--verify', saved.ref]).stdout !== saved.sha)) return false;
  const currentHead = headSha(root);
  let headAdvanced = false;
  if (parent !== currentHead) {
    if (!opts.allowHeadAdvance || !saved || !parent || !currentHead) return false;
    // The saved checkpoint must have been created at the current HEAD so the advanced commit(s)
    // remain reachable through it after the branch is rewound.
    const savedHistory = git(root, ['rev-list', '--parents', '-1', saved.sha]);
    const savedParent = savedHistory.stdout.split(' ')[1];
    if (savedHistory.code !== 0 || savedParent !== currentHead) return false;
    if (git(root, ['symbolic-ref', '-q', 'HEAD']).code !== 0) return false;
    if (git(root, ['merge-base', '--is-ancestor', parent, currentHead]).code !== 0) return false;
    headAdvanced = true;
  }
  const rewindHead = (): boolean => {
    if (!headAdvanced) return true;
    const branchRef = git(root, ['symbolic-ref', '-q', 'HEAD']);
    if (branchRef.code !== 0 || !branchRef.stdout) return false;
    if (git(root, ['update-ref', '-m', 'symphony: restore pre-task checkpoint', branchRef.stdout, parent, currentHead!]).code !== 0) return false;
    return headSha(root) === parent;
  };

  // Limit restoration to the delta from the saved snapshot. Never blanket-clean
  // untracked files or hard-reset the checkout, even when restoring fails.
  const dir = mkdtempSync(join(tmpdir(), 'symphony-restore-'));
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index') };
    if (skipPaths.length) {
      // Build full worktree tree (live skipPaths + live non-protected) and target tree (live skipPaths + ref non-protected)
      // so `read-tree -m -u` touches zero bytes of `skipPaths` on disk!
      if (!stageWorktree(root, dir, [])) return false;
      const currentFull = gitWithEnv(root, ['write-tree'], env);
      if (currentFull.code !== 0 || !currentFull.stdout) return false;
      if (saved) {
        const currentCommit = commitTreeRevision(root, skipPaths)?.tree;
        if (currentCommit !== saved.tree && currentFull.stdout !== saved.tree) return false;
      }
      if (expectedBranch !== undefined && currentBranch(root) !== expectedBranch) return false;
      if (headSha(root) !== currentHead) return false;
      const overlaidTarget = overlayWorktreeSkipPaths(root, targetRefTree.stdout, skipPaths, dir);
      if (!overlaidTarget) return false;
      if (gitWithEnv(root, ['read-tree', '-m', '-u', currentFull.stdout, overlaidTarget], env).code !== 0) return false;
      if (index.code === 0 && index.stdout) {
        const swapped = atomicReplaceIndexPreserving(root, index.stdout, skipPaths, { runId: opts.runId });
        if (!swapped.ok) return false;
      }
      if (!rewindHead()) return false;
      return worktreeRevision(root)?.tree === overlaidTarget;
    }

    if (!stageWorktree(root, dir, [])) return false;
    const current = gitWithEnv(root, ['write-tree'], env);
    if (current.code !== 0 || !current.stdout || (saved && current.stdout !== saved.tree)) return false;
    if (expectedBranch !== undefined && currentBranch(root) !== expectedBranch) return false;
    if (headSha(root) !== currentHead) return false;
    if (gitWithEnv(root, ['read-tree', '-m', '-u', current.stdout, target.stdout], env).code !== 0) return false;
    if (index.code === 0 && git(root, ['read-tree', index.stdout]).code !== 0) return false;
    if (!rewindHead()) return false;
    return worktreeRevision(root)?.tree === targetRefTree.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Snapshot the current uncommitted worktree — tracked edits and untracked files alike — as a stash
 * commit object, leaving the worktree itself untouched. Returns the commit sha, or undefined when the
 * tree is clean or git refuses. Paired with {@link restoreWorktree} so a refused docs rewrite can be
 * discarded without losing work that was already in the tree before the session ran.
 */
export function snapshotWorktree(root: string): string | undefined {
  if (dirtyFiles(root).length === 0) return undefined;
  // Stage everything (including untracked files) so the stash commit captures the full worktree, then
  // drop the staged state again — `reset` leaves the working tree exactly as it was. `.symphony/` is
  // the harness's own directory: it must stay out of the snapshot or applying it back would collide
  // with the live lock/state the run is holding.
  if (git(root, ['add', '-A', '--', '.', ':(exclude).symphony']).code !== 0) return undefined;
  try {
    const created = git(root, ['stash', 'create']);
    return created.code === 0 && created.stdout ? created.stdout : undefined;
  } finally {
    git(root, ['reset', '-q']);
  }
}

/**
 * Discard every uncommitted change — including untracked files a session created — and, when a
 * snapshot was taken, restore the pre-session worktree exactly. Used when a split/replan rewrite is
 * refused, so the rejected rewrite can never be swept into the next session's task commit.
 */
export function restoreWorktree(root: string, snapshot: string | undefined): void {
  git(root, ['reset', '-q', '--hard', 'HEAD']);
  git(root, ['clean', '-qfd']);
  if (snapshot) {
    git(root, ['stash', 'apply', '--quiet', snapshot]);
    git(root, ['reset', '-q']);
  }
}

/** Directory names that are never worth committing. */
const IGNORE_DIRS = new Set([
  'node_modules', 'dist', 'build', 'target', 'coverage', '.next', '.nuxt', '.cache',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.turbo', '.parcel-cache', '.symphony',
  '.gradle', '.idea', '.vscode',
]);

/** File basename patterns that are ephemeral or secret; maps to the ignore pattern to add. */
const IGNORE_FILES: Array<[RegExp, string]> = [
  [/^\.env/i, '.env*'],
  [/\.log$/i, '*.log'],
  [/\.tmp$/i, '*.tmp'],
  [/\.temp$/i, '*.temp'],
  [/\.swp$/i, '*.swp'],
  [/\.swo$/i, '*.swo'],
  [/~$/, '*~'],
  [/^\.ds_store$/i, '.DS_Store'],
  [/^thumbs\.db$/i, 'Thumbs.db'],
  [/\.py[co]$/i, '*.pyc'],
  [/\.class$/i, '*.class'],
  [/\.o$/, '*.o'],
  [/\.obj$/i, '*.obj'],
  [/\.tsbuildinfo$/i, '*.tsbuildinfo'],
  [/\.pid$/i, '*.pid'],
  [/\.orig$/i, '*.orig'],
  [/\.rej$/i, '*.rej'],
  [/\.pem$/i, '*.pem'],
  [/\.key$/i, '*.key'],
  [/\.p12$/i, '*.p12'],
  [/^id_rsa/i, 'id_rsa*'],
  [/^id_ed25519/i, 'id_ed25519*'],
  [/^\.npmrc$/i, '.npmrc'],
  [/^\.netrc$/i, '.netrc'],
  [/^credentials(\.(json|ya?ml|txt|ini))?$/i, 'credentials*'],
  [/\.sqlite$/i, '*.sqlite'],
];

function patternFor(relPath: string, extra: string[]): string | undefined {
  const segs = relPath.split('/');
  for (const seg of segs) if (IGNORE_DIRS.has(seg)) return `${seg}/`;
  const base = segs[segs.length - 1];
  for (const [re, pattern] of IGNORE_FILES) if (re.test(base)) return pattern;
  for (const e of extra) {
    const pat = e.trim();
    if (!pat) continue;
    if (pat.endsWith('/') ? segs.includes(pat.slice(0, -1)) : globMatch(pat, base) || globMatch(pat, relPath)) return pat;
  }
  return undefined;
}

/** Minimal glob: `*` matches within a path segment, `?` one char. */
function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
  return re.test(value);
}

export interface GitignoreGuard {
  /** Ignore patterns appended to .gitignore. */
  added: string[];
  /** Untracked files now covered by an ignore pattern (excluded from the commit). */
  ignored: string[];
  /** Untracked files that look like normal work and will be committed. */
  committed: string[];
}

/**
 * Before `git add -A`, keep obviously ephemeral or secret untracked files out of the commit by adding
 * their patterns to .gitignore. Anything that is not recognised as ephemeral is treated as real work
 * and committed (agent-created source files must still land). Never throws.
 */
export function guardGitignore(root: string, opts: { enabled?: boolean; extra?: string[] } = {}): GitignoreGuard {
  const out: GitignoreGuard = { added: [], ignored: [], committed: [] };
  if (opts.enabled === false) return out;
  let untracked: string[];
  try { untracked = untrackedFiles(root); } catch { return out; }
  if (!untracked.length) return out;

  const extra = opts.extra ?? [];
  const patterns = new Set<string>();
  for (const f of untracked) {
    const p = patternFor(f, extra);
    if (p) { patterns.add(p); out.ignored.push(f); }
    else out.committed.push(f);
  }
  if (!patterns.size) return out;

  const path = join(root, '.gitignore');
  const list = [...patterns].sort();
  try {
    const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    const missing = list.filter((p) => !have.has(p));
    if (missing.length) {
      const prefix = existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
      appendFileSync(path, `${prefix}# added by symphony (ephemeral/secret files)\n${missing.join('\n')}\n`);
      out.added = missing;
    }
  } catch {
    return { added: [], ignored: [], committed: untracked };
  }
  return out;
}

export type CommitOutcome =
  | { status: 'clean' }
  | { status: 'committed'; sha: string; files: number }
  | { status: 'failed'; detail: string };

/**
 * The literal subject prefix a task's commits start with, derived from the configured commit message
 * template: `{id}: {title} [{status}]` → `T05: `. Used to find a task's commits for `reset --revert`
 * even when the template has been customised. Undefined when the template does not contain `{id}`.
 */
export function commitPrefix(template: string, id: string): string | undefined {
  const i = template.indexOf('{id}');
  if (i === -1) return undefined;
  const before = template.slice(0, i);
  // A placeholder before {id} means the subject has no literal prefix to match on.
  if (before.includes('{')) return undefined;
  const after = template.slice(i + 4);
  const next = after.indexOf('{');
  return `${before}${id}${next === -1 ? after : after.slice(0, next)}`;
}

/** `git add -A && git commit` when the tree is dirty. When `preserveHeadFor` is set, builds `commitTreeSha` in an isolated temp index and delegates to `commitExactTree` so `.git/index` and protected docs are never mutated in place. Never pushes. */
export function commitAll(
  root: string,
  message: string,
  log?: (m: string) => void,
  opts: {
    autoIgnoreUntracked?: boolean;
    extraIgnore?: string[];
    expectedBranch?: string;
    preserveHeadFor?: string[];
    preserveIndexFor?: string[];
    runId?: string;
  } = {},
): CommitOutcome {
  if (opts.expectedBranch !== undefined) {
    const branch = currentBranch(root);
    if (branch !== opts.expectedBranch) {
      return { status: 'failed', detail: `branch changed from ${opts.expectedBranch} to ${branch}; refusing to commit (an agent session switched branches)` };
    }
  }
  const guard = guardGitignore(root, { enabled: opts.autoIgnoreUntracked, extra: opts.extraIgnore });
  if (guard.added.length && log) log(`auto-ignored ephemeral/secret files via .gitignore: ${guard.added.join(', ')}`);
  if (guard.committed.length && log) log(`committing ${guard.committed.length} untracked file(s): ${guard.committed.slice(0, 8).join(', ')}${guard.committed.length > 8 ? ', …' : ''}`);

  const preserveHead = normalizeRelPaths(opts.preserveHeadFor);
  const preserveIdx = normalizeRelPaths(opts.preserveIndexFor ?? opts.preserveHeadFor);
  if (preserveHead.length || preserveIdx.length) {
    const rev = commitTreeRevision(root, preserveHead);
    if (!rev) return { status: 'failed', detail: 'could not compute protected commit tree' };
    return commitExactTree(root, rev.tree, message, {
      expectedBranch: opts.expectedBranch,
      preserveIndexFor: preserveIdx,
      runId: opts.runId,
    });
  }

  const files = dirtyFiles(root);
  if (files.length === 0) return { status: 'clean' };
  const add = git(root, ['add', '-A']);
  if (add.code !== 0) return { status: 'failed', detail: `git add: ${add.stderr.slice(0, 300)}` };
  const commit = git(root, ['commit', '-q', '-m', message]);
  if (commit.code !== 0) return { status: 'failed', detail: `git commit: ${(commit.stderr || commit.stdout).slice(0, 300)}` };
  const sha = git(root, ['rev-parse', '--short', 'HEAD']).stdout;
  return { status: 'committed', sha, files: files.length };
}

/**
 * Commit an already-approved full commit tree (`commitTreeSha`) onto the current branch without
 * staging or rewriting the worktree. When `preserveIndexFor` is set, updates `.git/index` via
 * lock-first `atomicReplaceIndexPreserving` instead of `git reset -q` so staged protected edits
 * survive crashes at every instruction.
 */
export function commitExactTree(
  root: string,
  tree: string,
  message: string,
  opts: { expectedBranch?: string; preserveIndexFor?: string[]; runId?: string; beforeRef?: (sha: string) => void } = {},
): CommitOutcome {
  if (opts.expectedBranch !== undefined) {
    const branch = currentBranch(root);
    if (branch !== opts.expectedBranch) {
      return { status: 'failed', detail: `branch changed from ${opts.expectedBranch} to ${branch}; refusing to commit (an agent session switched branches)` };
    }
  }
  if (git(root, ['cat-file', '-e', `${tree}^{tree}`]).code !== 0) {
    return { status: 'failed', detail: `approved tree ${tree.slice(0, 12)} does not exist in the repository` };
  }
  const head = headSha(root);
  const headTree = head ? git(root, ['rev-parse', `${head}^{tree}`]).stdout : undefined;
  const preserveIdx = normalizeRelPaths(opts.preserveIndexFor);
  if (head && headTree === tree) {
    opts.beforeRef?.(head);
    if (preserveIdx.length) {
      const swap = atomicReplaceIndexPreserving(root, tree, preserveIdx, { runId: opts.runId });
      if (!swap.ok) return { status: 'failed', detail: `atomic index sync failed: ${swap.error}` };
    }
    return { status: 'clean' };
  }

  const args = ['-c', 'user.name=symphony', '-c', 'user.email=symphony@localhost', 'commit-tree', tree];
  if (head) args.push('-p', head);
  args.push('-m', message);
  const commit = git(root, args);
  if (commit.code !== 0 || !commit.stdout) {
    return { status: 'failed', detail: `git commit-tree: ${(commit.stderr || commit.stdout).slice(0, 300)}` };
  }
  const newSha = commit.stdout;
  const sym = git(root, ['symbolic-ref', '-q', 'HEAD']);
  const ref = sym.code === 0 && sym.stdout ? sym.stdout : 'HEAD';
  if (opts.beforeRef && ref !== 'refs/heads/' + opts.expectedBranch) return { status: 'failed', detail: 'private branch changed' };
  opts.beforeRef?.(newSha);
  const upd = head
    ? git(root, ['update-ref', ref, newSha, head])
    : git(root, ['update-ref', ref, newSha]);
  if (upd.code !== 0) {
    return { status: 'failed', detail: `git update-ref ${ref}: ${(upd.stderr || upd.stdout).slice(0, 300)}` };
  }
  // Keep the real index in sync with the new HEAD without ever losing staged protected entries.
  if (preserveIdx.length) {
    const swap = atomicReplaceIndexPreserving(root, tree, preserveIdx, { runId: opts.runId });
    if (!swap.ok) return { status: 'failed', detail: `atomic index swap after exact-tree commit failed: ${swap.error}` };
  } else {
    const reset = git(root, ['reset', '-q']);
    if (reset.code !== 0) {
      return { status: 'failed', detail: `git reset after exact-tree commit: ${(reset.stderr || reset.stdout).slice(0, 300)}` };
    }
  }
  const files = headTree
    ? git(root, ['diff', '--name-only', headTree, tree]).stdout.split('\n').filter(Boolean).length
    : git(root, ['ls-tree', '-r', '--name-only', tree]).stdout.split('\n').filter(Boolean).length;
  const short = git(root, ['rev-parse', '--short', 'HEAD']).stdout || newSha;
  return { status: 'committed', sha: short, files };
}

/** Full commit hashes whose subject starts with `prefix` (default `<id>:`), newest first. Used by `reset --revert`. */
export function commitsForTask(root: string, id: string, prefix = `${id}:`): string[] {
  const r = git(root, ['log', '--format=%H%x09%s']);
  if (r.code !== 0 || !r.stdout) return [];
  return r.stdout
    .split('\n')
    .map((l) => l.split('\t'))
    .filter(([, subject]) => subject?.startsWith(prefix))
    .map(([sha]) => sha);
}

export function describeCommit(c: CommitOutcome): string {
  switch (c.status) {
    case 'clean': return 'clean (nothing to commit)';
    case 'committed': return `committed ${c.sha} (${c.files} file${c.files === 1 ? '' : 's'})`;
    case 'failed': return `commit failed: ${c.detail}`;
  }
}

/** Append missing entries to <root>/.gitignore. Returns the entries added. */
export function ensureGitignore(root: string, entries: string[], comment = 'symphony harness (local tool, not tracked)'): string[] {
  const path = join(root, '.gitignore');
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = entries.filter((e) => !have.has(e));
  if (missing.length === 0) return [];
  const prefix = existing.length && !existing.endsWith('\n') ? '\n' : '';
  appendFileSync(path, `${prefix}${existing.length ? '\n' : ''}# ${comment}\n${missing.join('\n')}\n`);
  return missing;
}
