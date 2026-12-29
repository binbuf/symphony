import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { git } from '../git.js';
import type { Paths } from '../paths.js';
import { UsageError } from '../util.js';

export interface WorkspaceIdentity {
  id: string;
  taskSet: string;
  ownerRoot: string;
  commonGitDir: string;
  workspacesDir: string;
  baseSha: string;
  ttlHours?: number;
}

export function assertPilotSet(name: string): void {
  if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(name) || /\.$|^default$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) {
    throw new UsageError('trusted_local requires --set with a dedicated, path-safe named task set');
  }
}

function repoHash(dir: string): string {
  return createHash('sha256').update(process.platform === 'win32' ? dir.toLowerCase() : dir).digest('hex');
}

export function workspaceLayout(input: WorkspaceIdentity) {
  if (input.ttlHours !== undefined && !validExpiry(input.ttlHours)) throw new UsageError('Invalid workspace expiry');
  if (!/^[a-f0-9]{32}$/.test(input.id) || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(input.baseSha)
    || ![input.ownerRoot, input.commonGitDir, input.workspacesDir].every(isAbsolute)) {
    throw new UsageError('Invalid workspace identity, absolute paths and pinned commit required');
  }
  const hash = repoHash(input.commonGitDir);
  const root = join(input.workspacesDir, hash, input.id);
  return {
    repoHash: hash, root, branch: 'symphony/pilot/' + input.id,
    worktree: join(root, 'worktree'), checks: join(root, 'checks'),
    frozen: join(root, 'frozen'), evidence: join(root, 'evidence'),
  };
}

export function validExpiry(hours: number): boolean {
  const ms = hours * 3600000;
  return ms >= 1 && Number.isFinite(new Date(Date.now() + ms).getTime());
}

function contains(parent: string, path: string): boolean {
  const r = relative(parent, path);
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep);
}

// Walk through the first missing component without mkdir. lstat catches
// dangling symlinks and Windows junctions that existsSync would miss.
export function durableDirectory(path: string): string {
  const missing: string[] = [];
  let canonical: string | undefined;
  for (let p = resolve(path); ; p = dirname(p)) {
    // A mounted home or macOS system alias can be a legitimate anchor. Still
    // inspect every component below that anchor, including the configured root.
    if (process.platform !== 'win32' && p !== resolve(path) &&
        (p === homedir() || (process.platform === 'darwin' && ['/var', '/tmp'].includes(p)))) {
      canonical ??= join(realpathSync.native(p), ...missing);
      break;
    }
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) missing.unshift(basename(p));
    else {
      if (st.isSymbolicLink() || !st.isDirectory()) throw new UsageError('Unexpected file, symlink or junction at ' + p);
      canonical ??= join(realpathSync.native(p), ...missing);
    }
    if (dirname(p) === p) break;
  }
  if (!canonical || dirname(canonical) === canonical) throw new UsageError('Select a dedicated directory for paths.workspacesDir');
  return canonical;
}

/** Read only. Repeat at creation under the controller lock, before writing any intent. */
export function inspectRepository(paths: Paths, managed: readonly string[] = []) {
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'].some(k => process.env[k])) {
    throw new UsageError('Unset Git directory/index overrides before inspecting the pilot');
  }
  const ownerRoot = realpathSync.native(paths.root);
  const info = git(ownerRoot, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--verify', 'HEAD^{commit}']);
  const [top, common, baseSha] = info.stdout.split(/\r?\n/);
  if (info.code || !top || !common || !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(baseSha ?? '') || relative(ownerRoot, realpathSync.native(top))) {
    throw new UsageError('trusted_local requires the exact Git checkout root and a committed baseline');
  }
  const commonGitDir = realpathSync.native(common);
  const workspacesDir = durableDirectory(paths.workspacesDir);
  const registered = git(ownerRoot, ['worktree', 'list', '--porcelain', '-z']);
  const listing = registered.code === 129 ? git(ownerRoot, ['-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain']) : registered;
  if (listing.code) throw new UsageError('Cannot inspect registered Git worktrees');
  const checkouts = listing.stdout.split(registered.code ? /\r?\n/ : '\0').filter(x => x.startsWith('worktree ')).map(x => {
    if (!isAbsolute(x.slice(9))) throw new UsageError('Ambiguous worktree registration');
    return resolve(x.slice(9));
  }).filter(p => !managed.includes(p));
  const hash = repoHash(commonGitDir);
  const repositoryDir = durableDirectory(join(workspacesDir, hash));
  const directories = [paths.runs, paths.symphony, paths.designDir, paths.docs, paths.logsDir, paths.progressDir, paths.tasksDir, paths.adrDir,
    ...[paths.log, paths.state, paths.goals, paths.index, paths.stop].map(p => dirname(p))];
  for (const p of [ownerRoot, commonGitDir, ...checkouts, ...[...new Set(directories)].map(durableDirectory)]) {
    if (contains(workspacesDir, p) || contains(p, workspacesDir)) throw new UsageError('paths.workspacesDir overlaps ' + p);
  }
  if (contains(realpathSync.native(tmpdir()), workspacesDir)) throw new UsageError('paths.workspacesDir cannot use temporary storage');
  return { ownerRoot, commonGitDir, baseSha, workspacesDir, repoHash: hash, repositoryDir };
}
