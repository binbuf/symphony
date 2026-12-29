import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Config } from '../config.js';
import { assertControllerLock, assertControllerRoot } from '../daemon/lock.js';
import { git, headSha, snapshotProtectedDocs, type ProtectedSnapshot } from '../git.js';
import { resolveProtectedPaths, unionProtectedPaths } from '../goals/design.js';
import { loadGoalsDoc } from '../goals/parser.js';
import { resolvePaths, type Paths } from '../paths.js';
import type { SymphonyStore, WorkspaceRow } from '../store/index.js';
import { UsageError } from '../util.js';
import { durableDirectory, inspectRepository, workspaceLayout } from './identity.js';

interface Request {
  paths: Paths;
  config: Config;
  store: SymphonyStore;
  taskSet: string;
}

interface Projection {
  goals: string;
  docs: string;
  design: string;
  owner: ProtectedSnapshot;
  worker?: ProtectedSnapshot;
}

export interface PilotWorkspace {
  isolated?: boolean;
  authorized?: () => ReturnType<typeof import('../goals/contract.js').loadContract>;
  readonly store: SymphonyStore;
  budget?: import('./budget.js').PilotBudget;
  controller: Paths;
  paths: Paths;
  row: WorkspaceRow;
  protectedPaths: string[];
  layout: ReturnType<typeof workspaceLayout>;
  assertCurrent(): void;
  recordIntent(task: string, sha: string, candidate: string, assessment: string): void;
  finish(task: string, sha: string, candidate: string, assessment: string): void;
  abandonIntent(task: string): void;
}

function requireState(valid: unknown, message: string): asserts valid {
  if (!valid) throw new UsageError('Workspace ' + message);
}

function checked(root: string, ...args: string[]): string {
  const r = git(root, ['--no-optional-locks', '--literal-pathspecs', ...args]);
  requireState(r.code === 0, 'Git ' + args[0] + ' failed: ' + r.stderr);
  return r.stdout;
}

function local(root: string, path: string): string {
  const p = relative(root, resolve(root, path)).split(sep).join('/');
  requireState(p && !isAbsolute(p) && !p.split('/').some(x =>
    /^(?:\.\.?|\.git|\.symphony|node_modules|\.env(?:\..*)?)$/i.test(x) || /[\x00-\x1f:*?\[\]\\]/.test(x)),
    'path outside project or unsupported: ' + path);
  return p;
}

function inspectFile(root: string, path: string): void {
  const target = join(root, local(root, path));
  durableDirectory(dirname(target));
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st) return;
  requireState(!st.isSymbolicLink() && (st.isFile() || st.isDirectory()), 'unsupported link or special file: ' + path);
  if (st.isDirectory()) {
    for (const child of readdirSync(target)) inspectFile(root, join(path, child));
  }
}

function snapshot(root: string, paths: string[]): ProtectedSnapshot {
  for (const p of paths) inspectFile(root, p);
  const staged = checked(root, 'ls-files', '--stage', '-z', '--', ...paths);
  requireState(staged.split('\0').every(line => !line || /^100(?:644|755) [0-9a-f]+ 0\t/.test(line)), 'unsupported protected index');
  const snap = snapshotProtectedDocs(root, paths);
  for (const [p, entry] of Object.entries(snap.entries)) {
    requireState(entry.worktreeSha256 || !existsSync(join(root, p)), 'cannot read protected file ' + p);
  }
  return snap;
}

function matches(root: string, expected: ProtectedSnapshot) {
  const now = snapshot(root, expected.paths);
  for (const key of new Set([...Object.keys(now.entries), ...Object.keys(expected.entries)])) {
    requireState(JSON.stringify(now.entries[key]) === JSON.stringify(expected.entries[key]), 'protected input changed: ' + key);
  }
}

function plan(paths: Paths, config: Config): Projection {
  const root = paths.root;
  const goals = local(root, paths.goals);
  inspectFile(root, goals);
  const doc = loadGoalsDoc(paths.goals, { maxBytes: config.goals.maxGoalsBytes });
  const docs = local(root, paths.docs);
  const design = local(root, paths.designDir);
  for (const p of [...config.goals.designDocs, ...(doc.frontMatter.designDocs ?? [])]) {
    requireState(!isAbsolute(p), 'absolute design reference must be project-relative');
    local(root, p);
    requireState(existsSync(join(root, p)), 'missing design reference ' + p);
  }
  const inputs = unionProtectedPaths(resolveProtectedPaths(paths, config, doc).map(p => local(root, p)));
  return { docs, goals, design, owner: snapshot(root, inputs) };
}

function cleanProduct(root: string, inputs: string[], base: string) {
  // No status refresh in the operator index. Disable rename collapsing so both
  // sides of a rename crossing the protected boundary are checked.
  const changes = checked(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none');
  const dirty = changes.split('\0').filter(Boolean).map(line => line.slice(3)).filter(p =>
    !p.startsWith('.symphony/') && p !== '.stop' && !inputs.some(i => p === i || p.startsWith(i + '/')));
  requireState(!dirty.length, 'dirty product paths: ' + dirty.join(', '));
  const entries = checked(root, 'ls-tree', '-rz', base);
  for (const line of entries.split('\0').filter(Boolean)) {
    const p = line.slice(line.indexOf('\t') + 1);
    requireState(/^100(?:644|755) blob /.test(line), 'unsupported link or submodule: ' + p);
    requireState(!/(^|\/)(\.symphony|node_modules|\.env(?:\..*)?|\.stop)(\/|$)/i.test(p), 'unsupported local input: ' + p);
  }
}

function sha(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function freeze(controller: Paths, dir: string, projection: Projection, creating: boolean) {
  for (const [p, entry] of Object.entries(projection.owner.entries)) {
    if (!entry.worktreeSha256) continue;
    const target = join(dir, local(controller.root, p));
    durableDirectory(dirname(target));
    if (creating && !existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(join(controller.root, p)), { flag: 'wx', mode: 0o600, flush: true });
    }
    requireState(lstatSync(target, { throwIfNoEntry: false })?.isFile() && sha(readFileSync(target)) === entry.worktreeSha256,
      'missing or modified frozen input: ' + p);
  }
}

function project(worker: string, frozen: string, projection: Projection) {
  const baseline = snapshot(worker, projection.owner.paths);
  const desired = projection.owner.entries;
  for (const p of new Set([...Object.keys(baseline.entries), ...Object.keys(desired)])) {
    const file = join(worker, p);
    const entry = desired[p];
    if (!entry?.exists) {
      if (existsSync(file)) unlinkSync(file);
    } else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, readFileSync(join(frozen, p)));
    }
  }
  projection.worker = snapshot(worker, projection.owner.paths);
  for (const [path, entry] of Object.entries(desired)) {
    requireState((projection.worker.entries[path]?.worktreeSha256 ?? null) === entry.worktreeSha256, 'projection mismatch: ' + path);
  }
}

function layoutFor(row: WorkspaceRow) {
  const layout = workspaceLayout({ id: row.id, taskSet: row.task_set, ownerRoot: row.owner_root,
    commonGitDir: row.common_git_dir, workspacesDir: row.workspaces_dir, baseSha: row.base_sha });
  requireState(layout.worktree === row.worktree_path && layout.branch === row.branch && layout.repoHash === row.repo_hash,
    'identity inconsistent with stored location');
  return layout;
}

function registration(row: WorkspaceRow): string {
  const root = row.worktree_path;
  requireState(durableDirectory(root) === root && lstatSync(join(root, '.git'), { throwIfNoEntry: false })?.isFile(),
    'missing or ambiguous worktree registration');
  const result = checked(root, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir', 'HEAD');
  const [top, common, admin, tip] = result.split(/\r?\n/);
  requireState(realpathSync.native(top) === root && realpathSync.native(common) === row.common_git_dir &&
    dirname(realpathSync.native(admin)) === join(row.common_git_dir, 'worktrees') &&
    realpathSync.native(readFileSync(join(admin, 'gitdir'), 'utf8').trim()) === join(root, '.git') &&
    readFileSync(join(admin, 'locked'), 'utf8').trim() === 'symphony-' + row.id &&
    checked(root, 'symbolic-ref', 'HEAD') === 'refs/heads/' + row.branch, 'registration or branch ownership changed');
  requireState(tip === (row.current_sha ?? row.base_sha) || tip === row.pending_commit, 'unexpected private branch tip');
  return tip;
}

function validateTree(row: WorkspaceRow, tree: string, protectedPaths: string[]) {
  const diff = checked(row.worktree_path, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', row.base_sha, tree, '--', ...protectedPaths);
  requireState(!diff, 'protected baseline blobs changed: ' + diff);
}

function routedPaths(controller: Paths, row: WorkspaceRow, projection: Projection): Paths {
  const product = resolvePaths(row.worktree_path, { docs: projection.docs, goals: projection.goals, design: projection.design });
  return { ...controller, root: product.root, docs: product.docs, goals: product.goals, designDir: product.designDir,
    roadmap: product.roadmap, tasksDir: product.tasksDir, progress: product.progress, progressDir: product.progressDir,
    logsDir: product.logsDir, adrDir: product.adrDir, index: product.index };
}

function openRecorded(controller: Paths, store: SymphonyStore, row: WorkspaceRow): PilotWorkspace {
  const layout = layoutFor(row);
  requireState(row.status === 'ready' && row.projection_json, 'missing prepared projection');
  const projection: Projection = JSON.parse(row.projection_json);
  const paths = routedPaths(controller, row, projection);
  const protectedPaths = projection.owner.paths;
  const current = () => {
    const live = store.getWorkspace(row.task_set);
    requireState(live?.id === row.id && live.status === 'ready', 'binding changed');
    return live;
  };
  const assertCurrent = () => {
    assertControllerLock(controller);
    requireState(paths.root === layout.worktree && paths.db === controller.db, 'execution paths changed');
    requireState(!['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'].some(k => process.env[k]),
      'Git directory override during recovery');
    const live = current();
    requireState(realpathSync.native(controller.root) === row.owner_root &&
      realpathSync.native(checked(controller.root, 'rev-parse', '--path-format=absolute', '--git-common-dir')) === row.common_git_dir &&
      resolve(store.path) === resolve(controller.db), 'controller identity changed');
    requireState(durableDirectory(layout.root) === layout.root && readFileSync(join(layout.root, '.symphony-pilot'), 'utf8') === row.id,
      'ownership marker changed');
    for (const dir of [layout.frozen, layout.evidence, layout.checks]) {
      requireState(durableDirectory(dir) === dir && existsSync(dir), 'missing durable directory: ' + dir);
    }
    const tip = registration(live);
    if (live.pending_task) {
      const pending = store.getTask(live.pending_task, row.task_set);
      requireState(pending?.status === 'finalizing' && pending.branch === row.branch && pending.base_sha === live.current_sha &&
        pending.finalizing_tree_sha && pending.finalizing_non_protected_tree_sha && live.pending_commit &&
        !store.pendingSubtasks(live.pending_task, row.task_set).length, 'invalid pending finalization');
    } else requireState(!live.pending_commit, 'unbound pending commit');
    matches(controller.root, projection.owner);
    requireState(projection.worker, 'missing projection');
    matches(paths.root, projection.worker);
    freeze(controller, layout.frozen, projection, false);
    validateTree(row, tip, protectedPaths);
  };
  const workspace: PilotWorkspace = {
    controller, store, paths, layout, protectedPaths, get row() { return current(); }, assertCurrent,
    recordIntent(task, commit, candidate, assessment) {
      assertCurrent();
      const live = current();
      const t = store.getTask(task, row.task_set);
      requireState(!live.pending_commit && t?.status === 'finalizing' && t.branch === row.branch &&
        t.finalizing_tree_sha === candidate && t.finalizing_non_protected_tree_sha === assessment &&
        t.base_sha === live.current_sha && !store.pendingSubtasks(task, row.task_set).length, 'invalid finalization intent');
      requireState(checked(paths.root, 'rev-parse', commit + '^{tree}') === candidate &&
        (commit === live.current_sha || checked(paths.root, 'rev-list', '--parents', '-1', commit) === commit + ' ' + live.current_sha),
        'unexpected candidate parent or tree');
      validateTree(row, candidate, protectedPaths);
      store.db.prepare('UPDATE workspaces SET pending_commit=?, pending_task=? WHERE id=?').run(commit, task, row.id);
    },
    finish(task, commit, candidate, assessment) {
      assertCurrent();
      const live = current();
      requireState(commit === live.pending_commit && task === live.pending_task && headSha(paths.root) === commit &&
        checked(paths.root, 'rev-parse', 'HEAD^{tree}') === candidate, 'commit does not match intent');
      store.db.prepare(`UPDATE workspaces SET current_sha=?, candidate_tree_sha=?, assessment_tree_sha=?,
        pending_commit=NULL, pending_task=NULL WHERE id=?`).run(commit, candidate, assessment, row.id);
    },
    abandonIntent(task) {
      requireState(headSha(paths.root) === current().current_sha, 'cannot abandon a landed commit');
      store.db.prepare('UPDATE workspaces SET pending_commit=NULL, pending_task=NULL WHERE id=? AND pending_task=?').run(row.id, task);
    },
  };
  paths.pilot = workspace;
  assertCurrent();
  return workspace;
}

/** Recovery uses the dead run's own frozen locations, regardless of the next launcher's set or config. */
export function recoverPilotWorkspace(controller: Paths, store: SymphonyStore, set: string, id: string): PilotWorkspace {
  const row = store.getWorkspace(set);
  requireState(row?.id === id && row.task_set === set, 'missing or mismatched run binding');
  return openRecorded(controller, store, row);
}

/** Internal controller operation. The CLI remains inspection-only until the stop and evidence gates land. */
export function preparePilotWorkspace(input: Request, after?: (step: 'intent' | 'registered') => void): PilotWorkspace {
  const { paths, config, store, taskSet } = input;
  assertControllerLock(paths, taskSet);
  assertControllerRoot(paths);
  requireState(resolve(store.path) === resolve(paths.db) && config.execution.profile !== 'standard' &&
    config.git.checkpointMode === 'ref', 'requires trusted_local controller and ref checkpoints');
  const managed = store.db.prepare('SELECT worktree_path FROM workspaces').all().map(r => String(r.worktree_path));
  const repo = inspectRepository(paths, managed);
  let row = store.getWorkspace(taskSet);
  if (!row) {
    const projection = plan(paths, config);
    cleanProduct(paths.root, projection.owner.paths, repo.baseSha);
    row = store.transaction(() => {
      const created = store.prepareWorkspace({ ...repo, taskSet, id: randomBytes(16).toString('hex'), ttlHours: config.limits.workspaceTtlHours });
      store.db.prepare('UPDATE workspaces SET projection_json=? WHERE id=?').run(JSON.stringify(projection), created.id);
      return store.getWorkspace(taskSet)!;
    });
    after?.('intent');
  }
  requireState(row.task_set === taskSet && row.workspaces_dir === repo.workspacesDir && row.owner_root === repo.ownerRoot &&
    row.common_git_dir === repo.commonGitDir && row.projection_json, 'controller root or location changed');
  const projection: Projection = JSON.parse(row.projection_json);
  requireState(projection.goals === local(paths.root, paths.goals) && projection.design === local(paths.root, paths.designDir),
    'planning location changed');
  requireState(JSON.stringify(plan(paths, config).owner.paths) === JSON.stringify(projection.owner.paths),
    'protected planning paths changed');
  if (row.status === 'ready') return openRecorded(paths, store, row);
  requireState(row.status === 'preparing' && row.base_sha === repo.baseSha, 'ambiguous creation or changed baseline');
  matches(paths.root, projection.owner);
  cleanProduct(paths.root, projection.owner.paths, repo.baseSha);
  const layout = layoutFor(row);
  const marker = join(layout.root, '.symphony-pilot');
  durableDirectory(layout.root);
  if (!existsSync(layout.root)) {
    mkdirSync(repo.repositoryDir, { recursive: true });
    mkdirSync(layout.root, { mode: 0o700 });
    writeFileSync(marker, row.id, { flag: 'wx', flush: true });
  }
  requireState(lstatSync(marker, { throwIfNoEntry: false })?.isFile() && readFileSync(marker, 'utf8') === row.id, 'ambiguous ownership marker');
  for (const dir of [layout.frozen, layout.checks, layout.evidence]) {
    durableDirectory(dir);
    mkdirSync(dir, { recursive: true });
  }
  freeze(paths, layout.frozen, projection, true);
  if (!existsSync(layout.worktree)) {
    checked(paths.root, '-c', 'core.hooksPath=' + join(layout.root, 'disabled-hooks'), 'worktree', 'add',
      '--lock', '--reason', 'symphony-' + row.id, '-b', layout.branch, layout.worktree, row.base_sha);
  }
  registration(row);
  after?.('registered');
  // A partially rewritten projection is ambiguous. Only resume from an exact clean checkout.
  requireState(!checked(layout.worktree, 'status', '--porcelain=v1', '-z', '--untracked-files=all'), 'ambiguous worktree during creation');
  project(layout.worktree, layout.frozen, projection);
  matches(paths.root, projection.owner);
  store.transaction(() => {
    store.ensureGoalSetState(taskSet, repo.baseSha);
    store.db.prepare("UPDATE workspaces SET status='ready', current_sha=base_sha, projection_json=? WHERE id=?")
      .run(JSON.stringify(projection), row.id);
  });
  return openRecorded(paths, store, store.getWorkspace(taskSet)!);
}
