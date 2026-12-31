import {pendingReview} from './goals/handoff.js';
import {approveItem,calibrationRules,calibrationKey} from './goals/calibration.js';
import {standardCaptures} from './captures.js';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { progressView,progressMarkdown,progressSummary } from './progress.js';
import { basename, join } from 'node:path';
import { acceptanceExcludes, appendApproval, completeApprovalEvidence, criterionEvidenceHash, parseAcceptanceSpec, readApprovals, readGateResults } from './acceptance.js';
import { DEFAULTS, type CliOverrides, type Config } from './config.js';
import { ADR_TEMPLATE, DESIGN_README, GOALS_TEMPLATE, ROADMAP_TEMPLATE, TASK_TEMPLATE, docsContract } from './contract.js';
import { commitPrefix, commitsForTask, ensureGitignore, git, worktreeRevision } from './git.js';
import { buildDesignManifest, loadGoalsDoc, resolveEffectiveProtectedPaths, resolveExecutionMode } from './goals/index.js';
import type { Logger } from './logger.js';
import { rel, stopIgnoreEntry, type Paths } from './paths.js';
import { canonicalId, parseRoadmap, patchRoadmapFile, statusFromMarkers } from './roadmap.js';
import { openStore, type SymphonyStore } from './store/index.js';
import { discoverTasks, parseFrontMatter, type Task } from './tasks.js';
import { renderPrompt } from './templates.js';
import { UsageError, atomicWriteSync, ensureDir, fmtCost, nowIso, squash } from './util.js';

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

const MINIMAL_GOALS_CONFIG_YAML = `# Minimal Symphony v2.1 Goal-Driven configuration (all other sections use built-in defaults)
execution:
  mode: goals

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

goals:
  maxCycles: 25
  preReviewMode: auto
  codeReview:
    enabled: true
    cadence: every_task
  artPass:
    enabled: true
    cadence: on_ui_touch

watch:
  enabled: true
  intervalMin: 60

timeoutCheck:
  enabled: true
  initialDelayMin: 25
  intervalMin: 15
`;

/** Parse a roadmap task ID (T01, T05a, 5) or dynamic goal-mode task ID (D01, D01.1). */
export function parseUnifiedTaskId(raw: string): string | undefined {
  const dyn = /^\s*D(\d{1,4})((?:\.\d+)*)\s*$/i.exec(raw);
  if (dyn) return `D${String(Number(dyn[1])).padStart(2, '0')}${dyn[2] ?? ''}`;
  return canonicalId(raw);
}

/** Parse a goal ID (G01, g1, G12). */
export function parseGoalId(raw: string): string | undefined {
  const m = /^\s*G(\d{1,4})\s*$/i.exec(raw);
  if (!m) return undefined;
  return `G${String(Number(m[1])).padStart(2, '0')}`;
}

function writeIfMissing(path: string, content: string, created: string[]): void {
  if (existsSync(path)) return;
  ensureDir(join(path, '..'));
  writeFileSync(path, content);
  created.push(path);
}

export function scaffoldDocs(paths: Paths, opts: { roadmap: boolean; goals?: boolean; config: boolean; design?: boolean }): string[] {
  const created: string[] = [];
  ensureDir(paths.symphony);
  if (opts.goals) {
    ensureDir(paths.docs);
    writeIfMissing(paths.goals, GOALS_TEMPLATE, created);
  } else {
    ensureDir(paths.tasksDir);
    if (opts.roadmap) writeIfMissing(paths.roadmap, ROADMAP_TEMPLATE, created);
    writeIfMissing(join(paths.tasksDir, 'TEMPLATE.md'), TASK_TEMPLATE, created);
  }
  if (opts.design !== false) {
    ensureDir(paths.adrDir);
    writeIfMissing(join(paths.designDir, 'README.md'), DESIGN_README, created);
    writeIfMissing(join(paths.adrDir, '0000-template.md'), ADR_TEMPLATE, created);
  }
  if (opts.config && !existsSync(paths.config) && !existsSync(paths.configYml)) {
    writeFileSync(paths.config, opts.goals ? MINIMAL_GOALS_CONFIG_YAML : MINIMAL_CONFIG_YAML);
    created.push(paths.config);
  }
  return created;
}

export function initCommand(paths: Paths, log: Logger, opts: { design?: boolean; mode?: 'roadmap' | 'goals' } = {}): number {
  const isGoals = opts.mode === 'goals';
  const created = scaffoldDocs(paths, { roadmap: !isGoals, goals: isGoals, config: true, design: opts.design });
  const added = ensureGitignore(paths.root, ['.symphony/', ...(stopIgnoreEntry(paths) ? [stopIgnoreEntry(paths)!] : [])]);
  for (const p of created) log.info(`created ${p}`);
  if (added.length) log.info(`added ${added.join(', ')} to ${join(paths.root, '.gitignore')}`);
  if (!created.length && !added.length) log.info(`nothing to do; ${rel(paths.root, paths.docs)} and .symphony/ already initialised`);
  if (isGoals) {
    log.info(`next: describe goals in ${rel(paths.root, paths.goals)} and design specs in ${rel(paths.root, paths.designDir)}/, then: symphony doctor && symphony run`);
  } else {
    log.info(`next: describe tasks in ${rel(paths.root, paths.roadmap)} (+ ${rel(paths.root, paths.tasksDir)}/NN-slug.md), then: symphony doctor && symphony run`);
  }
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

function detectDisplayMode(paths: Paths, config: Config, cli: CliOverrides | undefined, activeSet: string | undefined, latestRunMode?: string): 'roadmap' | 'goals' {
  try {
    return resolveExecutionMode(paths, config, { cli, taskSet: activeSet });
  } catch {
    if (latestRunMode === 'goals') return 'goals';
    if (existsSync(paths.goals) && !existsSync(paths.roadmap)) return 'goals';
    return 'roadmap';
  }
}

export function statusCommand(paths: Paths, config: Config, log: Logger, json: boolean, activeSet?: string, opts: { cli?: CliOverrides;markdown?:boolean } = {}): number {
  const taskSet = activeSet ?? 'default';
  const data = withStore(paths, (store) => {
    const latest=store.db.prepare('SELECT id FROM runs WHERE task_set=? ORDER BY started_at DESC,rowid DESC LIMIT 1').get(taskSet);
    const run=latest?store.getRun(String(latest.id)):undefined;
    const displayMode = detectDisplayMode(paths, config, opts.cli, activeSet, run?.mode);
    const review=run && (run.status==='paused'||run.status==='error')?pendingReview(paths,taskSet,run.id):undefined;
    const reassessments=displayMode==='goals'?store.db.prepare('SELECT task_id,phase,payload FROM goal_reassessments WHERE task_set=?').all(taskSet)
      .map(r=>({task:String(r.task_id),phase:r.phase,resume:String(JSON.parse(String(r.payload)).proposal.resumeCondition)})):[];
    const rows = store.displayTasks(taskSet,displayMode);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const sessions = store.listSessions({ taskSet });
    const roleCosts = new Map<string, number>();
    let unmeteredSessions = 0;
    let totalTokens = 0;
    for (const s of sessions) {
      const key = s.role ?? s.kind;
      roleCosts.set(key, (roleCosts.get(key) ?? 0) + Number(s.cost_usd ?? 0));
      if (s.cost_usd === null || s.cost_usd === undefined) unmeteredSessions += 1;
      totalTokens += Number(s.input_tokens ?? 0) + Number(s.output_tokens ?? 0) + Number(s.reasoning_tokens ?? 0);
    }
    const goals = displayMode === 'goals' ? store.listGoals(taskSet) : [];
    const openFindings = displayMode === 'goals' ? store.listReviewFindings({ taskSet, status: 'open' }) : [];
    const reviewPasses = displayMode === 'goals' ? store.listReviewPasses({ taskSet, limit: 20 }) : [];
    const latestAssessment = displayMode === 'goals' ? store.latestGapAssessment(taskSet) : undefined;
    const goalState = displayMode === 'goals' ? store.getGoalSetState(taskSet) : undefined;
    return {
      run,
      displayMode,review,reassessments,progress:progressView(store,taskSet,displayMode,{paths,config}),
      rows,
      byId,
      roleCosts: Object.fromEntries(roleCosts),
      sessionCount: sessions.length,
      unmeteredSessions,
      totalTokens,
      goals,
      openFindings,
      reviewPasses,
      latestAssessment,
      goalState,
    };
  });

  if(!json)for(const entry of data.reassessments)log.plain(entry.task+' reassessment '+entry.phase+' · '+entry.resume);
  if(data.review && !json)log.plain('Pending review · '+data.review.title+' · '+data.review.file);
  if(opts.markdown){log.plain(progressMarkdown(data.progress));return 0;}
  if(!json)log.plain(progressSummary(data.progress));
  const unmeteredNote = data.unmeteredSessions > 0
    ? ` (+${data.unmeteredSessions} unmetered session${data.unmeteredSessions === 1 ? '' : 's'}${data.totalTokens > 0 ? `, ${data.totalTokens} tok` : ''})`
    : (data.totalTokens > 0 ? ` (${data.totalTokens} tok)` : '');

  if (data.displayMode === 'goals') {
    if (json) {
      log.plain(JSON.stringify({
        root: paths.root,
        mode: 'goals',
        set: activeSet ?? null,
        run: data.run ?? null,progress:data.progress,
        pendingReview:data.review??null,
        ...(data.reassessments.length?{reassessments:data.reassessments}:{}),
        goalState: data.goalState ?? null,
        goals: data.goals,
        latestAssessment: data.latestAssessment ?? null,
        reviewPasses: data.reviewPasses,
        openFindings: data.openFindings,
        tasks: data.rows,
        roleCosts: data.roleCosts,
        usage: { sessions: data.sessionCount, unmeteredSessions: data.unmeteredSessions, totalTokens: data.totalTokens },
      }, null, 2));
      return 0;
    }
    if (data.run) {
      log.plain(`run ${data.run.id} [goals] · ${data.run.status}${data.run.halt_category ? ` · ${data.run.halt_category}: ${data.run.halt_reason ?? ''}` : ''} · ${fmtCost(data.run.total_cost_usd)}${unmeteredNote}`);
    }
    const must = data.goals.filter((g) => g.priority === 'must');
    const should = data.goals.filter((g) => g.priority === 'should');
    const nice = data.goals.filter((g) => g.priority === 'nice');
    const met = (list: typeof data.goals) => list.filter((g) => g.status === 'met').length;
    log.plain(`goals: must ${met(must)}/${must.length} · should ${met(should)}/${should.length}${nice.length ? ` · nice ${met(nice)}/${nice.length}` : ''} · open findings: ${data.openFindings.length}`);
    if (data.latestAssessment) {
      log.plain(`latest gap assessment #${data.latestAssessment.assessment_num}: ${data.latestAssessment.decision} — ${squash(data.latestAssessment.rationale, 120)}`);
    }
    if (data.rows.length) {
      log.plain('id    status      verification  origin        goals         role        att  title');
      for (const r of data.rows) {
        log.plain([
          r.id.padEnd(5),
          r.status.padEnd(10),
          r.verification_state.padEnd(12),
          (r.origin ?? 'goal_gap').padEnd(12),
          (r.goalIds.join(',') || '-').padEnd(12),
          (r.assigned_role ?? 'workhorse').padEnd(10),
          String(r.attempts).padStart(3),
          `${r.title}${r.summary ? ` — ${squash(r.summary, 60)}` : ''}`,
        ].join('  '));
      }
    } else {
      log.plain('(no synthesized tasks yet)');
    }
    const done = data.rows.filter((r) => ['done', 'accepted'].includes(r.status)).length;
    const roleSummary = Object.entries(data.roleCosts).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${fmtCost(v)}`).join(' · ');
    log.plain(`\n${done}/${data.rows.length} dynamic tasks done · ${fmtCost(data.run?.total_cost_usd ?? 0)}${unmeteredNote}${roleSummary ? ` · ${roleSummary}` : ''}${activeSet ? ` · task set ${activeSet}` : ''}`);
    return 0;
  }

  const { tasks, bodies, roadmapError } = loadRoadmapTasks(paths);
  if (json) {
    log.plain(JSON.stringify({
      root: paths.root,
      mode: 'roadmap',
      set: activeSet ?? null,
      run: data.run ?? null,progress:data.progress,
      tasks: tasks.map((t) => ({ ...t, state: data.byId.get(t.id) ?? null })),
      roleCosts: data.roleCosts,
      usage: { sessions: data.sessionCount, unmeteredSessions: data.unmeteredSessions, totalTokens: data.totalTokens },
    }, null, 2));
    return 0;
  }
  if (data.run) {
    log.plain(`run ${data.run.id} · ${data.run.status}${data.run.halt_category ? ` · ${data.run.halt_category}: ${data.run.halt_reason ?? ''}` : ''} · ${fmtCost(data.run.total_cost_usd)}${unmeteredNote}`);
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

/** Acknowledgment records an owner decision. It cannot close a defect or approve a gate. */
export function acknowledgeFinding(paths:Paths,key:string,by:string,taskSet='default'){
  if(!key || !by.trim())throw new UsageError('Use symphony findings ack <key> --by <name>',4);
  return withStore(paths,store=>store.transaction(()=>{
    const post=/^post:(\d+)$/.exec(key);
    let reference:string;
    if(post){
      const note=store.getNote(Number(post[1]));
      if(!note || note.task_set!==taskSet || note.state!=='active' || note.category!=='owner_review')
        throw new UsageError('Unknown or acknowledged post-review preference',4);
      store.db.prepare("UPDATE knowledge_notes SET state='resolved' WHERE id=?").run(note.id);
      reference=note.title+' at '+note.candidate;
    }else{
      const rows=store.listReviewFindings({taskSet,status:'open'}).filter(f=>
        f.finding_key===key || f.pass_kind+':'+f.finding_key===key);
      if(rows.length!==1 || rows[0].classification!=='subjective_judgment')
        throw new UsageError('Expected one open subjective choice. Qualify an ambiguous key with art_pass: or code_review:.',4);
      const f=rows[0];
      store.db.prepare("UPDATE review_findings SET status='acknowledged',updated_at=? WHERE id=? AND status='open' AND classification='subjective_judgment'")
        .run(nowIso(),f.id);
      reference=f.pass_kind+' #'+f.review_pass_id+' at '+f.reviewed_tree_sha;
    }
    store.addDecision({taskSet,kind:'owner_ack',summary:by.trim()+' acknowledged '+key,rationale:reference});
    return 0;
  }));
}

export function goalsCommand(
  paths: Paths,
  config: Config,
  log: Logger,
  opts: { json?: boolean; markdown?:boolean;findings?: boolean; taskSet?: string } = {},
): number {
  const taskSet = opts.taskSet ?? 'default';
  const data = withStore(paths, (store) => {
    const state = store.getGoalSetState(taskSet);
    const goals = store.listGoals(taskSet);
    const assessments = store.listGapAssessments({ taskSet, limit: 10 });
    const reviewPasses = store.listReviewPasses({ taskSet, limit: 50 });
    const findings = opts.findings
      ? store.listReviewFindings({ taskSet })
      : store.listReviewFindings({ taskSet, status: 'open', limit: 200 });
    const preferences=store.listNotes({taskSet,category:'owner_review',modeScope:'goals',limit:opts.findings?-1:10000});
    return { state, goals, assessments, reviewPasses, findings, preferences, progress:progressView(store,taskSet,'goals',{paths,config}) };
  });

  if(opts.markdown){log.plain(progressMarkdown(data.progress));return 0;}
  if(!opts.json)log.plain(progressSummary(data.progress));
  // If no run has populated SQLite yet but GOALS.md exists on disk, show a live parsed preview.
  let parsedGoals: ReturnType<typeof loadGoalsDoc> | undefined;
  if (!data.goals.length && existsSync(paths.goals)) {
    parsedGoals = loadGoalsDoc(paths.goals);
  }

  if (opts.json) {
    log.plain(JSON.stringify({
      root: paths.root,
      taskSet,
      goalsFile: rel(paths.root, paths.goals),progress:data.progress,
      state: data.state ?? null,
      goals: data.goals.length
        ? data.goals
        : (parsedGoals?.goals.map((g) => ({
          id: g.id,
          priority: g.priority,
          tags: g.tags,
          title: g.title,
          status: 'unmet',
          evidence_summary: null,
          remaining_summary: null,
        })) ?? []),
      latestAssessment: data.assessments[0] ?? null,
      assessments: data.assessments,
      reviewPasses: data.reviewPasses,
      findings: data.findings, preferences:data.preferences,
    }, null, 2));
    return 0;
  }

  log.plain(`Goal Scorecard (${taskSet}) — ${rel(paths.root, paths.goals)}`);
  if (data.state) {
    log.plain(`baseline: ${data.state.base_sha.slice(0, 12)} · goals sha: ${(data.state.last_goals_sha256 ?? '-').slice(0, 12)} · design sha: ${(data.state.last_design_sha256 ?? '-').slice(0, 12)}`);
  }
  const rows = data.goals.length
    ? data.goals.map((g) => ({
      id: g.id,
      priority: g.priority,
      status: g.status,
      tags: g.tags,
      title: g.title,
      evidence: g.evidence_summary ?? '',
      remaining: g.remaining_summary ?? '',
    }))
    : (parsedGoals?.goals.map((g) => ({
      id: g.id,
      priority: g.priority,
      status: 'unmet',
      tags: g.tags,
      title: g.title,
      evidence: '',
      remaining: '(not yet assessed)',
    })) ?? []);

  if (!rows.length) {
    log.plain('(no goals recorded yet and no GOALS.md found)');
  } else {
    log.plain('id    prio    status    title');
    for (const g of rows) {
      const tagStr = g.tags.length ? ` [${g.tags.join(',')}]` : '';
      log.plain(`${g.id.padEnd(5)} ${g.priority.padEnd(7)} ${g.status.padEnd(9)} ${g.title}${tagStr}`);
      if (g.evidence) log.plain(`        evidence: ${squash(g.evidence, 120)}`);
      if (g.remaining && g.status !== 'met') log.plain(`        remaining: ${squash(g.remaining, 120)}`);
    }
  }

  const latest = data.assessments[0];
  if (latest) {
    log.plain(`\nLatest Gap Assessment (#${latest.assessment_num}, tasks_executed=${latest.tasks_executed}):`);
    log.plain(`  decision: ${latest.decision}${latest.selected_task_id ? ` -> ${latest.selected_task_id}` : ''}${latest.stop_audit_verdict ? ` · stop_audit=${latest.stop_audit_verdict}` : ''}`);
    log.plain(`  rationale: ${squash(latest.rationale, 200)}`);
    try {
      const lookahead = JSON.parse(latest.lookahead_json || '[]') as Array<{ title?: string; goalIds?: string[] }>;
      if (lookahead.length) {
        log.plain(`  lookahead: ${lookahead.map((l) => `${l.title ?? '?'}${l.goalIds?.length ? ` (${l.goalIds.join(',')})` : ''}`).join(' -> ')}`);
      }
    } catch { /* ignore */ }
  }

  if (data.reviewPasses.length) {
    log.plain(`\nReview Passes (recent ${Math.min(10, data.reviewPasses.length)} of ${data.reviewPasses.length}):`);
    for (const p of data.reviewPasses.slice(-10)) {
      log.plain(`  #${p.id} ${p.pass_kind.padEnd(11)} ${p.status.padEnd(9)} ${(p.verdict ?? '-').padEnd(22)} task=${p.source_task_id ?? '-'} tree=${p.reviewed_tree_sha.slice(0, 10)} new=${p.findings_new} resolved=${p.findings_resolved} blocking=${p.blocking_open_count}`);
    }
  }

  log.plain(`\nReview Findings (${opts.findings ? 'all' : 'open'}: ${data.findings.length}):`);
  for(const n of data.preferences)log.plain('  [owner review] post:'+n.id+' · '+n.title+' — '+n.content);
  if (!data.findings.length && !data.preferences.length) {
    log.plain('  (none)');
  } else {
    for (const f of data.findings) {
      if(f.classification==='subjective_judgment'){
        log.plain(`  [${f.status==='open'?'owner review':f.status}] ${f.pass_kind}:${f.finding_key} · tree ${f.reviewed_tree_sha.slice(0,12)} · review #${f.review_pass_id}: ${f.title} — ${f.detail} · ${f.recommendation}`);
        continue;
      }
      log.plain(`  [${f.severity}/${f.status}] ${f.pass_kind} ${f.finding_key}: ${f.title}`);
      if (f.files.length) log.plain(`    files: ${f.files.join(', ')}`);
      log.plain(`    ${squash(f.recommendation, 140)}`);
    }
  }
  void config;
  return 0;
}

export function logsCommand(paths: Paths, rawId: string | undefined, log: Logger, taskSet = 'default'): number {
  const id = rawId ? parseUnifiedTaskId(rawId) : undefined;
  if (rawId && !id) throw new UsageError(`logs ${rawId}: invalid task id`);
  return withStore(paths, (store) => {
    if (!id) {
      const sessions = store.listSessions({ taskSet }).slice(-20);
      if (!sessions.length) { log.info('no sessions recorded yet'); return 0; }
      for (const s of sessions) log.plain(`${s.id}  ${s.kind.padEnd(14)} ${(s.task_id ?? '-').padEnd(8)} ${s.status.padEnd(10)} ${s.model ?? ''}`);
      return 0;
    }
    // Compatibility: if a legacy per-task log file exists, print it.
    const legacy = join(paths.logsDir, `${id}.md`);
    if (existsSync(legacy)) {
      log.plain(`--- ${rel(paths.root, legacy)} ---`);
      process.stdout.write(readFileSync(legacy, 'utf8'));
      return 0;
    }
    const sessions = store.listSessions({ taskSet, taskId: id });
    if (!sessions.length) throw new UsageError(`logs ${id}: no sessions recorded yet`);
    for (const s of sessions) {
      log.plain(`--- ${s.kind} ${s.id} (${s.status}) ---`);
      log.plain(`${s.summary ?? ''}`);
      if (s.log_path && existsSync(s.log_path)) process.stdout.write(`${readFileSync(s.log_path, 'utf8').slice(-4000)}\n`);
    }
    return 0;
  });
}

export function acceptCommand(paths: Paths, rawIds: string[], note: string | undefined, log: Logger, taskSet = 'default'): number {
  return withStore(paths, (store) => {
    for (const raw of rawIds) {
      const id = parseUnifiedTaskId(raw);
      if (!id) throw new UsageError(`accept ${raw}: invalid task id`);
      const row = store.getTask(id, taskSet);
      if (!row) throw new UsageError(`accept ${id}: no task state recorded`);
      if (['done', 'accepted'].includes(row.status)) { log.info(`${id} already ${row.status}; nothing to accept`); continue; }
      if (!['blocked', 'failed', 'running', 'pending'].includes(row.status)) throw new UsageError(`accept ${id}: cannot accept a ${row.status} task`);
      store.updateTask(id, taskSet, { status: 'accepted', summary: `accepted by human${note ? ` — ${note}` : ''} | was ${row.status}: ${row.summary ?? ''}` });
      log.info(`${id}: ${row.status} -> accepted${note ? ` (${note})` : ''}`);
      if (row.mode_scope === 'roadmap') {
        try { patchRoadmapFile(paths.roadmap, id, 'accepted'); } catch (e) { log.warn(`${id}: could not patch ROADMAP.md: ${(e as Error).message}`); }
      }
    }
    return 0;
  });
}

/** Compute the revision that the goals controller will bind to a task package. */
export function captureTree(paths: Paths, config: Config, taskSet='default') {
  const doc = loadGoalsDoc(paths.goals);
  const exclude = withStore(paths, store =>
    acceptanceExcludes(paths, resolveEffectiveProtectedPaths(paths, config, store, taskSet, doc)));
  const revision = worktreeRevision(paths.root, exclude);
  if (!revision) throw new UsageError('Cannot snapshot candidate for capture', 4);
  return revision.tree;
}

export function approveCommand(
  paths: Paths,
  rawId: string,
  criterionId: string | undefined,
  opts: { approver?: string; note?: string; global?: boolean; config?: Config; log: Logger; taskSet?: string; cli?: CliOverrides },
): number {
  const { log } = opts;
  const taskSet = opts.taskSet ?? 'default';
  const cfg = opts.config ?? DEFAULTS;
  const quoteArg = (v: string) => (/\s|["']/.test(v) ? JSON.stringify(v) : v);
  const cliFlagParts: string[] = [];
  if (taskSet !== 'default') cliFlagParts.push(`--set ${quoteArg(taskSet)}`);
  if (opts.cli?.goalsPath) cliFlagParts.push(`--goals ${quoteArg(opts.cli.goalsPath)}`);
  if (opts.cli?.configPath) cliFlagParts.push(`--config ${quoteArg(opts.cli.configPath)}`);
  const approveFlags = cliFlagParts.length ? ` ${cliFlagParts.join(' ')}` : '';
  const goalRunFlags = [
    '--mode goals',
    ...cliFlagParts,
  ];
  const resumeSuffix = ` ${goalRunFlags.join(' ')}`;

  // Goal-mode approval: `symphony approve G01 [criterion]` or `symphony approve --global [criterion]`
  const goalId = opts.global || rawId === '__goals_global__' ? '__goals_global__' : parseGoalId(rawId);
  if (goalId) {
    if (!existsSync(paths.goals)) throw new UsageError(`approve ${goalId}: ${rel(paths.root, paths.goals)} does not exist`);
    const parsed = loadGoalsDoc(paths.goals);
    const designManifest = buildDesignManifest(paths, cfg, parsed);
    const spec = goalId === '__goals_global__'
      ? parsed.globalAcceptance
      : parsed.goals.find((g) => g.id === goalId)?.acceptance;
    if (goalId !== '__goals_global__' && !parsed.goals.some((g) => g.id === goalId)) {
      throw new UsageError(`approve ${goalId}: no such goal in ${rel(paths.root, paths.goals)}`);
    }
    if(opts.global && cfg.goals.calibration && (criterionId==='calibration'||criterionId?.startsWith('calibration/'))){
      const rule=calibrationRules(cfg).find(r=>calibrationKey(cfg,r)===criterionId);
      if(!rule)throw new UsageError('Use the specific calibration command from the pending review.',4);
      if(spec?.criteria.some(c=>c.id===criterionId))throw new UsageError('Reserved calibration criterion name',4);
      return withStore(paths,store=>{
        const exclude=acceptanceExcludes(paths,resolveEffectiveProtectedPaths(paths,cfg,store,taskSet,parsed));
        const tree=worktreeRevision(paths.root,exclude)?.tree;
        if(!tree)throw new UsageError('Missing calibration revision',4);
        approveItem({store,taskSet,paths,tree,config:cfg,goals:parsed.sha256,design:designManifest.sha256},rule,
          opts.approver?.trim()??'',opts.note);
        log.info('Calibration recorded. Resume with symphony run'+resumeSuffix);
        return 0;
      });
    }
    if (!spec) {
      throw new UsageError(`approve ${goalId}: no symphony-acceptance block found for ${goalId}`);
    }
    const humanCriteria = spec.criteria.filter((c) => c.gates.some((g) => g.kind === 'human'));
    return withStore(paths, (store) => {
      const protectedPaths = resolveEffectiveProtectedPaths(paths, cfg, store, taskSet, parsed);
      if (!criterionId) {
        if (!humanCriteria.length) throw new UsageError(`approve ${goalId}: acceptance contract has no human gate`);
        const results = readGateResults(paths, goalId, { store, taskSet });
        const approvals = readApprovals(paths, goalId, { store, taskSet });
        log.plain(`human approvals for ${goalId}:`);
        for (const c of humanCriteria) {
          const latest = results.filter((r) => r.criterionId === c.id && r.gate === 'human').at(-1);
          const approved = approvals.filter((a) => a.criterionId === c.id
            && a.goalsSha256 === parsed.sha256
            && a.designManifestSha256 === designManifest.sha256).at(-1);
          const status = latest?.status ?? (approved ? 'approved' : 'not evaluated');
          const approver = c.gates.find((g) => g.kind === 'human')?.approver;
          log.plain(`  ${c.id} [${status}]${approver ? ` (approver: ${approver})` : ''} — ${c.text}`);
        }
        log.plain(`run: symphony approve ${goalId === '__goals_global__' ? '--global' : goalId} <criterion> --by "<name>"${approveFlags}`);
        return 0;
      }
      const criterion = humanCriteria.find((c) => c.id === criterionId);
      if (!criterion) {
        throw new UsageError(`approve ${goalId} ${criterionId}: no human gate with that criterion id (${humanCriteria.map((c) => c.id).join(', ') || 'none'})`);
      }
      const revision = worktreeRevision(paths.root, acceptanceExcludes(paths, protectedPaths));
      if (!revision) throw new UsageError(`approve ${goalId}: could not snapshot the non-protected worktree revision (is this a git repository?)`);
      const results = readGateResults(paths, goalId, { store, taskSet });
      const hasNonHuman = criterion.gates.some((g) => g.kind !== 'human');
      const atRevision = results.filter((r) => r.criterionId === criterion.id
        && r.gate !== 'human'
        && r.revision.tree === revision.tree
        && (r.goalsSha256 ?? '') === parsed.sha256
        && (r.designManifestSha256 ?? '') === designManifest.sha256);
      if (hasNonHuman && !completeApprovalEvidence(criterion, atRevision, paths)) {
        throw new UsageError(`approve ${goalId}: no complete passing non-human gate evidence for "${criterion.id}" at non-protected tree ${revision.tree.slice(0, 12)} and current GOALS/design hashes; run the stop evaluation first, then approve`);
      }
      const captures=standardCaptures(paths.root,cfg,revision.tree);
      if(captures && !store.db.prepare(`SELECT 1 FROM gap_assessments WHERE task_set=? AND tree_sha=?
            AND goals_sha256=? AND design_manifest_sha256=? AND verify_status='pending_human'
            AND json_extract(progress_vector_json,'$.captureHash')=?`)
          .get(taskSet,revision.tree,parsed.sha256,designManifest.sha256,captures.captureHash))
        throw new UsageError('Run the stop evaluation on this capture manifest before approving',4);
      const evidenceHash = criterionEvidenceHash(criterion, results, revision.tree, {
        captureHash:captures?.captureHash,
        goalsSha256: parsed.sha256,
        designManifestSha256: designManifest.sha256,
      });
      const approver = opts.approver?.trim() || process.env.USERNAME || process.env.USER || 'human';
      const requiredApprover = criterion.gates.find(g => g.kind === 'human')?.approver;
      if (requiredApprover && requiredApprover !== approver) throw new UsageError('approval requires ' + requiredApprover);
      appendApproval(paths, {
        taskId: goalId,
        criterionId: criterion.id,
        approver,
        at: nowIso(),
        revision: revision.tree,
        evidenceHash,
        goalsSha256: parsed.sha256,
        designManifestSha256: designManifest.sha256,
        ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
      }, { store, taskSet });
      log.info(`${goalId}: approved ${criterion.id} by ${approver} at tree ${revision.tree.slice(0, 12)} (goals ${parsed.sha256.slice(0, 8)}, design ${designManifest.sha256.slice(0, 8)})`);
      log.info(`approval recorded in SQLite (${rel(paths.root, paths.db)}); re-run \`symphony run${resumeSuffix}\` to complete stop verification`);
      return 0;
    });
  }

  const id = canonicalId(rawId);
  if (!id) throw new UsageError(`approve ${rawId}: invalid task or goal id`);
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
    if (hasNonHuman && !completeApprovalEvidence(criterion, atRevision, paths)) {
      throw new UsageError(`approve ${id}: no complete passing non-human gate evidence for "${criterion.id}" at revision ${revision.tree.slice(0, 12)}; run the task until its gates have been evaluated, then approve`);
    }
    const evidenceHash = criterionEvidenceHash(criterion, results, revision.tree);
    const approver = opts.approver?.trim() || process.env.USERNAME || process.env.USER || 'human';
    const requiredApprover = criterion.gates.find(g => g.kind === 'human')?.approver;
    if (requiredApprover && requiredApprover !== approver) throw new UsageError('approval requires ' + requiredApprover);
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

export function steerCommand(paths: Paths, rawId: string, message: string | undefined, opts: { duration?:string; resolve?:string; by?: string; global?: boolean; log: Logger; taskSet?: string }): number {
  const { log } = opts;
  const taskSet = opts.taskSet ?? 'default';

  const targetId = opts.global || rawId === '__global__'
    ? '__global__'
    : (parseGoalId(rawId) ?? parseUnifiedTaskId(rawId));
  if (!targetId) throw new UsageError(`steer ${rawId}: invalid task or goal id (use T05, D01, G01, or --global)`);

  return withStore(paths, (store) => {
    if (targetId !== '__global__') {
      if (targetId.startsWith('G')) {
        const hasDbGoal = Boolean(store.getGoal(targetId, taskSet));
        let hasFileGoal = false;
        if (!hasDbGoal && existsSync(paths.goals)) {
          try { hasFileGoal = loadGoalsDoc(paths.goals).goals.some((g) => g.id === targetId); } catch { /* ignore */ }
        }
        if (!hasDbGoal && !hasFileGoal) throw new UsageError(`steer ${rawId}: no such goal in ${rel(paths.root, paths.goals)} or SQLite`);
      } else if (targetId.startsWith('D')) {
        if (!store.getTask(targetId, taskSet)) throw new UsageError(`steer ${rawId}: no such dynamic task in SQLite`);
      } else {
        const { tasks } = loadRoadmapTasks(paths);
        const task = tasks.find((t) => t.id === targetId) ?? store.getTask(targetId, taskSet);
        if (!task) throw new UsageError(`steer ${rawId}: no such task in ROADMAP.md`);
      }
    }

    if(opts.resolve!==undefined){
      const id=Number(opts.resolve);
      if(message || !store.pendingSteering(taskSet,targetId).some(x=>x.id===id) || !store.resolveSteering(taskSet,id))
        throw new UsageError('Resolve a pending steering ID for this target without additional text',4);
      log.info('Resolved steering #'+id);
      return 0;
    }
    if (!message?.trim()) {
      const pending = store.pendingSteering(taskSet, targetId);
      if (!pending.length) { log.info(`${targetId}: no pending steering`); return 0; }
      log.plain(`pending steering for ${targetId}:`);
      for (const m of pending) log.plain(`  #${m.id} ${m.duration} ${m.created_at}${m.author ? ` · ${m.author}` : ''}: ${m.note.split('\n')[0]}`);
      return 0;
    }
    const duration=opts.duration ?? 'once';
    if(duration!=='once' && duration!=='until_resolved' && duration!=='project')throw new UsageError('Invalid steering duration',4);
    store.addSteering({ taskSet,duration,taskId:targetId, author: opts.by ?? null, note: message });
    log.info(`queued steering for ${targetId} in ${rel(paths.root, paths.db)} (picked up at the next session boundary)`);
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
      store.resetGoalState(taskSet);
      const latest = store.latestRun();
      if (latest?.halt_category) store.updateRun(latest.id, { halt_category: null, halt_reason: null, status: 'stopped' });
    });
    for (const t of tasks) { try { patchRoadmapFile(paths.roadmap, t.id, 'pending'); } catch { /* best effort */ } }
    log.info('all task and goal state cleared; the next run will start fresh');
    return 0;
  }
  if (!rawId) throw new UsageError('reset: give a task id (e.g. symphony reset T05 or D01), or --all to clear everything');
  const id = parseUnifiedTaskId(rawId);
  if (!id) throw new UsageError(`reset ${rawId}: invalid task id`);
  const roadmapTask = tasks.find((t) => t.id === id);
  const dbTask = withStore(paths, (store) => store.getTask(id, taskSet));
  if (!roadmapTask && !dbTask) {
    throw new UsageError(`reset ${rawId}: no such task in ROADMAP.md or SQLite`);
  }
  if (revert) {
    const template = opts.commitTemplate ?? '{id}: {title} [{status}]';
    const prefix = commitPrefix(template, id);
    if (prefix === undefined) throw new UsageError(`reset --revert: commitMessageTemplate "${template}" does not contain {id}`);
    for (const sha of commitsForTask(paths.root, id, prefix)) {
      const r = git(paths.root, ['revert', '--no-edit', sha]);
      if (r.code !== 0) { log.error(`${id}: git revert ${sha.slice(0, 8)} failed: ${(r.stderr || r.stdout).slice(0, 300)}`); return 1; }
      log.info(`${id}: reverted ${sha.slice(0, 8)}`);
    }
  }
  withStore(paths, (store) => { store.deleteTask(id, taskSet); });
  if (roadmapTask) {
    try { patchRoadmapFile(paths.roadmap, roadmapTask.id, 'pending'); } catch { /* best effort */ }
  }
  log.info(`${id}: state cleared; it will run again from the start${revert ? ' (commits reverted)' : ''}`);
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

export function briefCommand(paths: Paths, log: Logger, opts: { design?: boolean; mode?: 'roadmap' | 'goals'; pilot?:boolean } = {}): number {
  const design = opts.design !== false;
  if (opts.mode === 'goals') {
    log.plain(renderPrompt('brief-goals.md', {
      pilotContract: opts.pilot ? renderPrompt('brief-contract.md',{}) : '',
      projectName: basename(paths.root),
      docs: rel(paths.root, paths.docs),
      goals: rel(paths.root, paths.goals),
      designDir: rel(paths.root, paths.designDir),
      adr: rel(paths.root, paths.adrDir),
    }));
    return 0;
  }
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
  modeScope?:'project'|'roadmap'|'goals';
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
        const note = store.addNote({modeScope:opts.modeScope,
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
