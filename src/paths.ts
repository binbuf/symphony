import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { expandHome } from './util.js';

/** Every user-facing location can be overridden from symphony.config.json (`paths` section). */
export interface PathOverrides {
  workspacesDir?: string;
  /** Planning package directory. Default `docs/` (a legacy `.docs/` is honoured when present). */
  docs?: string;
  roadmap?: string;
  /** Goal-driven execution spec (`docs/GOALS.md`). */
  goals?: string;
  progress?: string;
  /** Per-task progress notes (`TNN.md`). Default `docs/progress/`. */
  progressDir?: string;
  tasks?: string;
  design?: string;
  adr?: string;
  /** Per-task run logs (`TNN.md`). Default `docs/logs/`. */
  logs?: string;
  /** Generated repo map. Default `docs/INDEX.md`. */
  index?: string;
  /** Graceful-pause sentinel. Default `.stop` in the project root. */
  stop?: string;
  state?: string;
  runs?: string;
  log?: string;
}

export interface Paths {
  /** Present only on private execution paths, never on controller paths. */
  pilot?: import('./pilot/workspace.js').PilotWorkspace;
  workspacesDir: string;
  root: string;
  docs: string;
  roadmap: string;
  /** Goal-driven spec (`docs/GOALS.md`). */
  goals: string;
  progress: string;
  /** Per-task progress notes (`TNN.md`), one file per task. */
  progressDir: string;
  tasksDir: string;
  designDir: string;
  adrDir: string;
  /** Per-task run logs (`TNN.md`), pipeline progress snapshots written after each task. */
  logsDir: string;
  /** Generated repo map (`docs/INDEX.md`): design-doc summaries + a source map, rewritten per task. */
  index: string;
  symphony: string;
  state: string;
  runs: string;
  log: string;
  stop: string;
  /** Legacy sentinel (`.symphony/STOP`) still honoured for backwards compatibility. */
  stopLegacy: string;
  lock: string;
  /** v2 YAML config in the installed location (`.symphony/symphony.config.yaml`). */
  config: string;
  /** Alternate YAML extension (`.yml`). */
  configYml: string;
  /** Root-level config for the main Symphony repo (`./symphony.config.yaml`). */
  rootConfig: string;
  /** Root-level `.yml` alternate. */
  rootConfigYml: string;
  /** Legacy v1 JSON config, only read by `symphony migrate`. */
  configLegacy: string;
  /** SQLite datastore (`.symphony/symphony.db`). */
  db: string;
  /** Atomic single-checkout daemon lock. */
  daemonLock: string;
  /** Serialized stale-lock recovery lock. */
  recoveryLock: string;
  /** Detached daemon log. */
  daemonLog: string;
}

/** Docs dir used when none is configured: `docs/`, unless a legacy `.docs/` already exists. */
export function defaultDocsDir(root: string): string {
  return existsSync(join(root, '.docs')) && !existsSync(join(root, 'docs')) ? '.docs' : 'docs';
}

const abs = (root: string, p: string): string => (isAbsolute(p) ? p : resolve(root, p));

/**
 * Project root resolution:
 * 1. --root override.
 * 2. Installed layout: this code lives in <root>/.symphony/dist/… → walk up to the `.symphony` dir.
 * 3. Development: walk up from cwd to the first dir containing `docs`, `.docs`, or `.git`.
 * 4. cwd.
 */
export function resolveRoot(rootOverride?: string): string {
  if (rootOverride) return resolve(rootOverride);
  let dir = import.meta.dirname;
  for (let i = 0; i < 8; i++) {
    if (basename(dir) === '.symphony') return dirname(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  let cwd = process.cwd();
  for (;;) {
    if (existsSync(join(cwd, 'docs')) || existsSync(join(cwd, '.docs')) || existsSync(join(cwd, '.git'))) return cwd;
    const parent = dirname(cwd);
    if (parent === cwd) break;
    cwd = parent;
  }
  return process.cwd();
}

export function resolvePaths(rootOverride?: string, overrides: PathOverrides = {}): Paths {
  const root = resolveRoot(rootOverride);
  const symphony = join(root, '.symphony');
  const docs = abs(root, overrides.docs ?? defaultDocsDir(root));
  const tasksDir = abs(root, overrides.tasks ?? join(docs, 'tasks'));
  const designDir = abs(root, overrides.design ?? join(docs, 'design'));
  return {
    root,
    workspacesDir: resolve(root, expandHome(overrides.workspacesDir ?? '~/.symphony/workspaces')),
    docs,
    roadmap: abs(root, overrides.roadmap ?? join(docs, 'ROADMAP.md')),
    goals: abs(root, overrides.goals ?? join(docs, 'GOALS.md')),
    progress: abs(root, overrides.progress ?? join(docs, 'PROGRESS.md')),
    progressDir: abs(root, overrides.progressDir ?? join(docs, 'progress')),
    tasksDir,
    designDir,
    adrDir: abs(root, overrides.adr ?? join(designDir, 'adr')),
    logsDir: abs(root, overrides.logs ?? join(docs, 'logs')),
    index: abs(root, overrides.index ?? join(docs, 'INDEX.md')),
    symphony,
    state: abs(root, overrides.state ?? join(symphony, 'state.json')),
    runs: abs(root, overrides.runs ?? join(symphony, 'runs')),
    log: abs(root, overrides.log ?? join(symphony, 'symphony.log')),
    stop: abs(root, overrides.stop ?? '.stop'),
    stopLegacy: join(symphony, 'STOP'),
    lock: join(symphony, 'lock'),
    config: join(symphony, 'symphony.config.yaml'),
    configYml: join(symphony, 'symphony.config.yml'),
    rootConfig: join(root, 'symphony.config.yaml'),
    rootConfigYml: join(root, 'symphony.config.yml'),
    configLegacy: join(symphony, 'symphony.config.json'),
    db: join(symphony, 'symphony.db'),
    daemonLock: join(symphony, 'daemon.lock'),
    recoveryLock: join(symphony, 'daemon.recovery.lock'),
    daemonLog: join(symphony, 'daemon.log'),
  };
}

/** Path relative to the project root, with forward slashes, for display and prompts. */
export function rel(root: string, p: string): string {
  const r = p.startsWith(root) ? p.slice(root.length + 1) : p;
  return r.replace(/\\/g, '/');
}

/** True when either the configured stop sentinel or the legacy `.symphony/STOP` exists. */
export function stopPresent(paths: Paths): boolean {
  return existsSync(paths.stop) || existsSync(paths.stopLegacy);
}

/** Create the graceful-pause sentinel (and its parent directory, when configured off the root). */
export function placeStop(paths: Paths): void {
  mkdirSync(dirname(paths.stop), { recursive: true });
  writeFileSync(paths.stop, '');
}

/** Remove the pause sentinel and its legacy alias, whichever are present. */
export function clearStop(paths: Paths): void {
  for (const f of [paths.stop, paths.stopLegacy]) { try { unlinkSync(f); } catch { /* not present */ } }
}

/** The stop sentinel relative to the root, when it lives inside the project (for .gitignore). */
export function stopIgnoreEntry(paths: Paths): string | undefined {
  return paths.stop.startsWith(paths.root) ? rel(paths.root, paths.stop) : undefined;
}

/** Directory under `.symphony/` holding a task set's isolated state, run logs and session files. */
export function taskSetStateDir(name: string): string {
  return `.symphony/sets/${name}`;
}

/**
 * Resolve a named task set's path overrides. The set's planning locations stand on their own — base
 * `paths` planning overrides do not leak in, so `docs: "docs/phase-2"` really means that package.
 * Harness state is isolated under `.symphony/sets/<name>/` unless the set names its own, so task ids
 * never collide across sets. The graceful-pause sentinel stays the project's one unless overridden.
 */
export function taskSetOverrides(base: PathOverrides, name: string, set: PathOverrides): PathOverrides {
  const dir = taskSetStateDir(name);
  const out: PathOverrides = { ...set };
  if (out.workspacesDir === undefined && base.workspacesDir !== undefined) out.workspacesDir = base.workspacesDir;
  if (out.stop === undefined && base.stop !== undefined) out.stop = base.stop;
  if (out.state === undefined) out.state = `${dir}/state.json`;
  if (out.runs === undefined) out.runs = `${dir}/runs`;
  if (out.log === undefined) out.log = `${dir}/symphony.log`;
  return out;
}
