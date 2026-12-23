import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { acceptanceExcludes, appendApproval, criterionEvidenceHash, parseAcceptanceSpec, readApprovals, readGateResults } from './acceptance.js';
import type { Config } from './config.js';
import { ADR_TEMPLATE, DESIGN_README, ROADMAP_TEMPLATE, TASK_TEMPLATE, docsContract } from './contract.js';
import { commitPrefix, commitsForTask, ensureGitignore, git, worktreeRevision } from './git.js';
import type { Logger } from './logger.js';
import { rel, stopIgnoreEntry, type Paths } from './paths.js';
import { canonicalId, parseRoadmap, patchRoadmapFile, statusFromMarkers } from './roadmap.js';
import { openStore, type SymphonyStore } from './store/index.js';
import { discoverTasks, parseFrontMatter, type Task } from './tasks.js';
import { renderPrompt } from './templates.js';
import { UsageError, atomicWriteSync, ensureDir, fmtCost, fmtDuration, fmtUsage, nowIso } from './util.js';

const MINIMAL_CONFIG_YAML = `# Minimal Symphony v2 configuration (all other sections use built-in defaults)
models:
  workhorse:
    provider: opencode
    modelProvider: deepinfra
    model: deepseek-ai/DeepSeek-V4.1-Flash-1214
    variant: high
  art:
    provider: codex
    model: gpt-6.3-astra
    variant: high
  escalation:
    provider: codex
    model: gpt-6.3-astra
    variant: high
  author:
    provider: codex
    model: gpt-6.3-astra
    variant: high
  advisor:
    provider: antigravity
    model: gemini-4-neon-high
    variant: high

advisor:
  enabled: true

watch:
  enabled: true
  intervalMin: 60

timeoutCheck:
  enabled: true
  initialDelayMin: 25
  intervalMin: 15
`;

function writeIfMissing(path: string, content: string, created: string[]): void {
  if (existsSync(path)) return;
  ensureDir(join(path, '..'));
  writeFileSync(path, content);
  created.push(path);
}

export function scaffoldDocs(paths: Paths, opts: { roadmap: boolean; config: boolean; design?: boolean }): string[] {
  const created: string[] = [];
  ensureDir(paths.tasksDir);
  ensureDir(paths.symphony);
  if (opts.roadmap) writeIfMissing(paths.roadmap, ROADMAP_TEMPLATE, created);
  writeIfMissing(join(paths.tasksDir, 'TEMPLATE.md'), TASK_TEMPLATE, created);
  if (opts.design !== false) {
    ensureDir(paths.adrDir);
    writeIfMissing(join(paths.designDir, 'README.md'), DESIGN_README, created);
    writeIfMissing(join(paths.adrDir, '0000-template.md'), ADR_TEMPLATE, created);
  }
  if (opts.config && !existsSync(paths.config) && !existsSync(paths.configYml)) {
    writeFileSync(paths.config, MINIMAL_CONFIG_YAML);
    created.push(paths.config);
  }
  return created;
}

export function initCommand(paths: Paths, log: Logger, opts: { design?: boolean } = {}): number {
  const created = scaffoldDocs(paths, { roadmap: true, config: true, design: opts.design });
  const added = ensureGitignore(paths.root, ['.symphony/', ...(stopIgnoreEntry(paths) ? [stopIgnoreEntry(paths)!] : [])]);
  for (const p of created) log.info(`created ${p}`);
  if (added.length) log.info(`added ${added.join(', ')} to ${join(paths.root, '.gitignore')}`);
  if (!created.length && !added.length) log.info(`nothing to do; ${rel(paths.root, paths.docs)} and .symphony/ already initialised`);
  log.info(`next: describe tasks in ${rel(paths.root, paths.roadmap)} (+ ${rel(paths.root, paths.tasksDir)}/NN-slug.md), then: symphony doctor && symphony run`);
  return 0;
}

function loadRoadmapTasks(paths: Paths): { tasks: Task[]; bodies: Map<string, string>; warnings: string[]; roadmapError?: string } {
  if (!existsSync(paths.roadmap)) return { tasks: [], bodies: new Map(), warnings: [] };
  try {
    const rm = parseRoadmap(readFileSync(paths.roadmap, 'utf8'));
    const { tasks, warnings } = discoverTasks(paths, rm);
    const bodies = new Map<string, string>();
    for (const t of tasks) {
      if (t.taskFile && existsSync(t.taskFile)) bodies.set(t.id, parseFrontMatter(readFileSync(t.taskFile, 'utf8')).body);
    }
    return { tasks, bodies, warnings };
  } catch (e) {
    return { tasks: [], bodies: new Map(), warnings: [], roadmapError: (e as Error).message };
  }
}

function withStore<T>(paths: Paths, fn: (store: SymphonyStore) => T): T {
  const store = openStore(paths);
  try { return fn(store); } finally { store.close(); }
}

export function statusCommand(paths: Paths, config: Config, log: Logger, json: boolean, activeSet?: string): number {
  const taskSet = activeSet ?? 'default';
  const { tasks, bodies, roadmapError } = loadRoadmapTasks(paths);
  const data = withStore(paths, (store) => {
    const run = store.latestRun();
    const rows = store.listTasks(taskSet);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const sessions = store.listSessions({ taskSet });
    const roleCosts = new Map<string, number>();
    for (const s of sessions) {
      const key = s.role ?? s.kind;
      roleCosts.set(key, (roleCosts.get(key) ?? 0) + Number(s.cost_usd ?? 0));
    }
    return { run, rows, byId, roleCosts: Object.fromEntries(roleCosts), sessionCount: sessions.length };
  });
  if (json) {
    log.plain(JSON.stringify({
      root: paths.root,
      set: activeSet ?? null,
      run: data.run ?? null,
      tasks: tasks.map((t) => ({ ...t, state: data.byId.get(t.id) ?? null })),
      roleCosts: data.roleCosts,
    }, null, 2));
    return 0;
  }
  if (data.run) {
    log.plain(`run ${data.run.id} · ${data.run.status}${data.run.halt_category ? ` · ${data.run.halt_category}: ${data.run.halt_reason ?? ''}` : ''} · ${fmtCost(data.run.total_cost_usd)}`);
  }
  if (roadmapError) log.warn(roadmapError);
  if (!tasks.length && data.rows.length) {
    for (const r of data.rows) log.plain(`${r.id}  ${r.status.padEnd(10)} ${r.title}${r.summary ? ` — ${r.summary}` : ''}`);
  } else {
    const head = ['id', 'status', 'role', 'att', 'title', 'summary'];
    log.plain(head.join('  '));
    const rm = existsSync(paths.roadmap) ? parseRoadmap(readFileSync(paths.roadmap, 'utf8')) : undefined;
    for (const t of tasks) {
      const row = data.byId.get(t.id);
      const bullet = rm?.bullets.find((b) => b.id === t.id);
      const status = row?.status ?? (bullet ? statusFromMarkers(bullet) : 'pending');
      log.plain([t.id, status.padEnd(10), (row?.assigned_role ?? 'workhorse').padEnd(10), String(row?.attempts ?? 0), t.title, row?.summary ?? ''].join('  '));
    }
  }
  const done = data.rows.filter((r) => ['done', 'accepted'].includes(r.status)).length;
  const roleSummary = Object.entries(data.roleCosts).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${fmtCost(v)}`).join(' · ');
  log.plain(`\n${done}/${tasks.length || data.rows.length} done · ${fmtCost(data.run?.total_cost_usd ?? 0)}${roleSummary ? ` · ${roleSummary}` : ''}${activeSet ? ` · task set ${activeSet}` : ''}`);
  void bodies; void config;
  return 0;
}

export function logsCommand(paths: Paths, rawId: string | undefined, log: Logger): number {
  const id = rawId ? canonicalId(rawId) : undefined;
  if (rawId && !id) throw new UsageError(`logs ${rawId}: invalid task id`);
  return withStore(paths, (store) => {
    if (!id) {
      const sessions = store.listSessions({ taskSet: 'default' }).slice(-20);
      if (!sessions.length) { log.info('no sessions recorded yet'); return 0; }
      for (const s of sessions) log.plain(`${s.id}  ${s.kind.padEnd(12)} ${(s.task_id ?? '-').padEnd(6)} ${s.status.padEnd(10)} ${s.model ?? ''}`);
      return 0;
    }
    // Compatibility: if a legacy per-task log file exists, print it.
    const legacy = join(paths.logsDir, `${id}.md`);
    if (existsSync(legacy)) {
      log.plain(`--- ${rel(paths.root, legacy)} ---`);
      process.stdout.write(readFileSync(legacy, 'utf8'));
      return 0;
    }
    const sessions = store.listSessions({ taskSet: 'default', taskId: id });
    if (!sessions.length) throw new UsageError(`logs ${id}: no sessions recorded yet`);
    for (const s of sessions) {
      log.plain(`--- ${s.kind} ${s.id} (${s.status}) ---`);
      log.plain(`${s.summary ?? ''}`);
      if (s.log_path && existsSync(s.log_path)) process.stdout.write(`${readFileSync(s.log_path, 'utf8').slice(-4000)}\n`);
    }
    return 0;
  });
}

export function acceptCommand(paths: Paths, rawIds: string[], note: string | undefined, log: Logger): number {
  return withStore(paths, (store) => {
    for (const raw of rawIds) {
      const id = canonicalId(raw);
      if (!id) throw new UsageError(`accept ${raw}: invalid task id`);
      const row = store.getTask(id, 'default');
      if (!row) throw new UsageError(`accept ${id}: no task state recorded`);
      if (['done', 'accepted'].includes(row.status)) { log.info(`${id} already ${row.status}; nothing to accept`); continue; }
      if (!['blocked', 'failed', 'running', 'pending'].includes(row.status)) throw new UsageError(`accept ${id}: cannot accept a ${row.status} task`);
      store.updateTask(id, 'default', { status: 'accepted', summary: `accepted by human${note ? ` — ${note}` : ''} | was ${row.status}: ${row.summary ?? ''}` });
      log.info(`${id}: ${row.status} -> accepted${note ? ` (${note})` : ''}`);
      try { patchRoadmapFile(paths.roadmap, id, 'accepted'); } catch (e) { log.warn(`${id}: could not patch ROADMAP.md: ${(e as Error).message}`); }
    }
    return 0;
  });
}

export function approveCommand(
  paths: Paths,
  rawId: string,
  criterionId: string | undefined,
  opts: { approver?: string; note?: string; log: Logger; taskSet?: string },
): number {
  const { log } = opts;
  const taskSet = opts.taskSet ?? 'default';
  const id = canonicalId(rawId);
  if (!id) throw new UsageError(`approve ${rawId}: invalid task id`);
  const { tasks } = loadRoadmapTasks(paths);
  const task = tasks.find((t) => t.id === id);
  if (!task) throw new UsageError(`approve ${rawId}: no such task in ROADMAP.md`);
  if (!task.taskFile || !existsSync(task.taskFile)) throw new UsageError(`approve ${id}: no task file, so there is no acceptance contract to approve`);
  const body = parseFrontMatter(readFileSync(task.taskFile, 'utf8')).body;
  const read = parseAcceptanceSpec(body);
  if (read.legacy) throw new UsageError(`approve ${id}: the task has no symphony-acceptance block; there is nothing to approve`);
  if (read.errors.length) throw new UsageError(`approve ${id}: the acceptance contract is invalid: ${read.errors.join('; ')}`);
  const spec = read.spec!;
  const humanCriteria = spec.criteria.filter((c) => c.gates.some((g) => g.kind === 'human'));
  return withStore(paths, (store) => {
    if (!criterionId) {
      if (!humanCriteria.length) throw new UsageError(`approve ${id}: its acceptance contract has no human gate`);
      const results = readGateResults(paths, id, { store, taskSet });
      const approvals = readApprovals(paths, id, { store, taskSet });
      log.plain(`human approvals for ${id}:`);
      for (const c of humanCriteria) {
        const latest = results.filter((r) => r.criterionId === c.id && r.gate === 'human').at(-1);
        const approved = approvals.filter((a) => a.criterionId === c.id).at(-1);
        const status = latest?.status ?? (approved ? 'approved' : 'not evaluated');
        const approver = c.gates.find((g) => g.kind === 'human')?.approver;
        log.plain(`  ${c.id} [${status}]${approver ? ` (approver: ${approver})` : ''} — ${c.text}`);
      }
      log.plain(`run: symphony approve ${id} <criterion> --by "<name>"`);
      return 0;
    }
    const criterion = humanCriteria.find((c) => c.id === criterionId);
    if (!criterion) {
      throw new UsageError(`approve ${id} ${criterionId}: no human gate with that criterion id (${humanCriteria.map((c) => c.id).join(', ') || 'none'})`);
    }
    const revision = worktreeRevision(paths.root, acceptanceExcludes(paths));
    if (!revision) throw new UsageError(`approve ${id}: could not snapshot the worktree revision (is this a git repository?)`);
    const results = readGateResults(paths, id, { store, taskSet });
    const hasNonHuman = criterion.gates.some((g) => g.kind !== 'human');
    const atRevision = results.filter((r) => r.criterionId === criterion.id && r.gate !== 'human' && r.revision.tree === revision.tree);
    if (hasNonHuman && !atRevision.length) {
      throw new UsageError(`approve ${id}: no non-human gate evidence for "${criterion.id}" at revision ${revision.tree.slice(0, 12)}; run the task until its gates have been evaluated, then approve`);
    }
    const evidenceHash = criterionEvidenceHash(criterion, results, revision.tree);
    const approver = opts.approver?.trim() || process.env.USERNAME || process.env.USER || 'human';
    appendApproval(paths, {
      taskId: id,
      criterionId: criterion.id,
      approver,
      at: nowIso(),
      revision: revision.tree,
      evidenceHash,
      ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
    }, { store, taskSet });
    log.info(`${id}: approved ${criterion.id} by ${approver} at revision ${revision.tree.slice(0, 12)}`);
    log.info(`approval recorded in SQLite (${rel(paths.root, paths.db)}); re-run with \`symphony run --retry --only ${id}\` to accept the task`);
    return 0;
  });
}

export function attentionCommand(paths: Paths, log: Logger, json: boolean, taskSet = 'default'): number {
  const items = withStore(paths, (store) => {
    const out: Array<{ kind: string; taskId?: string; runId?: string; detail: string }> = [];
    for (const t of store.listTasks(taskSet)) {
      if (t.status === 'blocked' || t.status === 'failed') out.push({ kind: t.status, taskId: t.id, detail: t.summary ?? t.status });
    }
    for (const r of store.listRuns(10)) {
      if (r.status === 'halted' || r.status === 'error') out.push({ kind: 'run', runId: r.id, detail: `${r.halt_category ?? r.status}: ${r.halt_reason ?? ''}` });
    }
    return out;
  });
  if (json) { log.plain(JSON.stringify({ at: nowIso(), items }, null, 2)); return 0; }
  if (!items.length) { log.info('nothing waiting for a human'); return 0; }
  for (const i of items) log.plain(`${i.kind.padEnd(8)} ${i.taskId ?? i.runId ?? ''}  ${i.detail}`);
  return 0;
}

export function steerCommand(paths: Paths, rawId: string, message: string | undefined, opts: { by?: string; log: Logger; taskSet?: string }): number {
  const { log } = opts;
  const taskSet = opts.taskSet ?? 'default';
  const id = canonicalId(rawId);
  if (!id) throw new UsageError(`steer ${rawId}: invalid task id`);
  const { tasks } = loadRoadmapTasks(paths);
  const task = tasks.find((t) => t.id === id);
  if (!task) throw new UsageError(`steer ${rawId}: no such task in ROADMAP.md`);
  return withStore(paths, (store) => {
    if (!message?.trim()) {
      const pending = store.pendingSteering(taskSet, id);
      if (!pending.length) { log.info(`${id}: no pending steering`); return 0; }
      log.plain(`pending steering for ${id}:`);
      for (const m of pending) log.plain(`  ${m.created_at}${m.author ? ` · ${m.author}` : ''}: ${m.note.split('\n')[0]}`);
      return 0;
    }
    store.addSteering({ taskSet, taskId: id, author: opts.by ?? null, note: message });
    log.info(`queued steering for ${id} in ${rel(paths.root, paths.db)} (picked up at the next session boundary)`);
    return 0;
  });
}

export function resetCommand(paths: Paths, rawId: string | undefined, opts: { revert: boolean; all?: boolean; log: Logger; commitTemplate?: string; taskSet?: string }): number {
  const { revert, log } = opts;
  const taskSet = opts.taskSet ?? 'default';
  const { tasks } = loadRoadmapTasks(paths);
  if (opts.all) {
    if (revert) throw new UsageError('reset --all cannot be combined with --revert');
    withStore(paths, (store) => {
      for (const t of store.listTasks(taskSet)) store.deleteTask(t.id, taskSet);
      const latest = store.latestRun();
      if (latest?.halt_category) store.updateRun(latest.id, { halt_category: null, halt_reason: null, status: 'stopped' });
    });
    for (const t of tasks) { try { patchRoadmapFile(paths.roadmap, t.id, 'pending'); } catch { /* best effort */ } }
    log.info('all task state cleared; every task will run from the start');
    return 0;
  }
  if (!rawId) throw new UsageError('reset: give a task id (e.g. symphony reset T05), or --all to clear everything');
  const id = canonicalId(rawId);
  if (!id) throw new UsageError(`reset ${rawId}: invalid task id`);
  const task = tasks.find((t) => t.id === id);
  if (!task) throw new UsageError(`reset ${rawId}: no such task in ROADMAP.md`);
  if (revert) {
    const template = opts.commitTemplate ?? '{id}: {title} [{status}]';
    const prefix = commitPrefix(template, task.id);
    if (prefix === undefined) throw new UsageError(`reset --revert: commitMessageTemplate "${template}" does not contain {id}`);
    for (const sha of commitsForTask(paths.root, task.id, prefix)) {
      const r = git(paths.root, ['revert', '--no-edit', sha]);
      if (r.code !== 0) { log.error(`${task.id}: git revert ${sha.slice(0, 8)} failed: ${(r.stderr || r.stdout).slice(0, 300)}`); return 1; }
      log.info(`${task.id}: reverted ${sha.slice(0, 8)}`);
    }
  }
  withStore(paths, (store) => { store.deleteTask(id, taskSet); });
  try { patchRoadmapFile(paths.roadmap, task.id, 'pending'); } catch { /* best effort */ }
  log.info(`${task.id}: state cleared; it will run again from the start${revert ? ' (commits reverted)' : ''}`);
  return 0;
}

export function clearHaltCommand(paths: Paths, log: Logger): number {
  return withStore(paths, (store) => {
    const run = store.latestRun();
    if (!run || !run.halt_category) { log.info('not halted'); return 0; }
    store.updateRun(run.id, { halt_category: null, halt_reason: null, status: 'stopped' });
    log.info(`cleared halt on run ${run.id} (${run.halt_category}: ${run.halt_reason ?? ''})`);
    return 0;
  });
}

export function briefCommand(paths: Paths, log: Logger, opts: { design?: boolean } = {}): number {
  const design = opts.design !== false;
  const d = {
    docs: rel(paths.root, paths.docs),
    roadmap: rel(paths.root, paths.roadmap),
    designDir: rel(paths.root, paths.designDir),
    adr: rel(paths.root, paths.adrDir),
    index: rel(paths.root, paths.index),
    progressDir: rel(paths.root, paths.progressDir),
  };
  const adrSection = design
    ? `## Record the foundational decisions as ADRs now

Before execution, the plan should already answer the decisions that are expensive to change. Write one numbered ADR under \`${d.adr}/\` (copy \`0000-template.md\`, start at \`0001\`) for each of: language/framework and runtime; datastore and data ownership; auth/identity; key external services and their failure modes; module/service boundaries; deployment and hosting; and the testing strategy. One page each: Status, Context, Decision, Consequences, and the alternatives rejected.`
    : '';
  log.plain(renderPrompt('brief.md', {
    projectName: basename(paths.root),
    docs: d.docs,
    roadmap: d.roadmap,
    designDir: d.designDir,
    index: d.index,
    progressDir: d.progressDir,
    contract: docsContract(paths, opts),
    adrSection,
  }));
  return 0;
}

export interface MemoryCommandOptions {
  json?: boolean;
  task?: string;
  path?: string;
  category?: string;
  title?: string;
  content?: string;
  paths?: string[];
  tags?: string[];
  importance?: number;
  out?: string;
  pivots?: boolean;
  limit?: number;
  taskSet?: string;
}

export function memoryCommand(paths: Paths, action: string | undefined, positionals: string[], opts: MemoryCommandOptions, log: Logger): number {
  const taskSet = opts.taskSet ?? 'default';
  return withStore(paths, (store) => {
    switch (action) {
      case 'search': {
        const query = positionals.join(' ').trim();
        if (!query) throw new UsageError('memory search: give a query, e.g. symphony memory search "fts5 triggers"');
        const res = store.searchMemory(query, { taskSet, limit: opts.limit ?? 20 });
        if (opts.json) { log.plain(JSON.stringify(res, null, 2)); return 0; }
        if (!res.notes.length && !res.decisions.length) { log.info(`no memory matches for "${query}"`); return 0; }
        if (res.decisions.length) {
          log.plain(`decisions (${res.decisions.length}):`);
          for (const d of res.decisions) log.plain(`  #${d.id} [${d.kind}] ${d.task_id ? `${d.task_id}: ` : ''}${d.summary} — ${d.rationale}`);
        }
        if (res.notes.length) {
          log.plain(`notes (${res.notes.length}):`);
          for (const n of res.notes) log.plain(`  #${n.id} [${n.category}] ${n.task_id ? `${n.task_id}: ` : ''}${n.title} — ${n.content}`);
        }
        return 0;
      }
      case 'notes': {
        let notes = store.listNotes({ taskSet, taskId: opts.task ? canonicalId(opts.task) ?? opts.task : undefined, category: opts.category, limit: opts.limit ?? 100 });
        if (opts.path) {
          const p = opts.path.replace(/\\/g, '/');
          notes = notes.filter((n) => n.scopePaths.some((sp) => sp === p || sp.startsWith(p) || p.startsWith(sp)));
        }
        if (opts.json) { log.plain(JSON.stringify(notes, null, 2)); return 0; }
        if (!notes.length) { log.info('no knowledge notes'); return 0; }
        for (const n of notes) log.plain(`#${n.id} [${n.category}]${n.importance === 3 ? '!' : ''} ${n.task_id ? `${n.task_id} ` : ''}${n.title}\n  ${n.content}${n.scopePaths.length ? `\n  scope: ${n.scopePaths.join(', ')}` : ''}`);
        return 0;
      }
      case 'decisions': {
        const decisions = store.listDecisions({ taskSet, taskId: opts.task ? canonicalId(opts.task) ?? opts.task : undefined, pivots: opts.pivots, limit: opts.limit ?? 100 });
        if (opts.json) { log.plain(JSON.stringify(decisions, null, 2)); return 0; }
        if (!decisions.length) { log.info('no decisions recorded'); return 0; }
        for (const d of decisions) log.plain(`#${d.id} [${d.kind}] ${d.task_id ? `${d.task_id}: ` : ''}${d.summary}\n  ${d.rationale}${d.affectedTasks.length ? `\n  affects: ${d.affectedTasks.join(', ')}` : ''}`);
        return 0;
      }
      case 'add': {
        const category = opts.category ?? positionals[0];
        const title = opts.title ?? positionals[1];
        const content = opts.content ?? positionals.slice(2).join(' ');
        if (!category || !title || !content) {
          throw new UsageError('memory add: give --category, --title and --content (or positionals: <category> <title> <content...>)');
        }
        const note = store.addNote({
          taskSet,
          taskId: opts.task ? canonicalId(opts.task) ?? opts.task : null,
          category,
          title,
          content,
          scopePaths: opts.paths ?? (opts.path ? [opts.path] : []),
          tags: opts.tags ?? [],
          importance: opts.importance ?? 2,
        });
        log.info(`added note #${note.id} [${note.category}] ${note.title}`);
        return 0;
      }
      case 'export': {
        const md = store.exportMemoryMarkdown({ taskSet });
        if (opts.out) {
          const outPath = opts.out.startsWith(paths.root) || /^[A-Za-z]:/.test(opts.out) ? opts.out : join(paths.root, opts.out);
          atomicWriteSync(outPath, md);
          log.info(`exported memory digest → ${outPath}`);
        } else {
          process.stdout.write(md);
        }
        return 0;
      }
      default:
        throw new UsageError(`memory: unknown action "${action ?? ''}"; expected search | notes | decisions | add | export`);
    }
  });
}

export function lintCommand(paths: Paths, config: Config, log: Logger): number {
  // Kept local to avoid a static cycle with removed v1 fields; lint checks docs layout + contracts.
  const { lintDocs, formatLint } = requireLint();
  const report = lintDocs(paths, { design: config.context.designDocs });
  formatLint(report).forEach((l) => log.plain(l));
  return report.ok ? 0 : 2;
}

import { formatLint, lintDocs } from './lint.js';
function requireLint(): { lintDocs: typeof lintDocs; formatLint: typeof formatLint } {
  return { lintDocs, formatLint };
}
