import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { evaluateAcceptance, acceptanceExcludes, parseAcceptanceSpec } from '../acceptance.js';
import { launchAgentSession, runAgentSession, type AgentSessionHandle } from '../agent-session.js';
import { runAdvisorPostReview, runAdvisorPreReview, type AdvisorSessionResult, type AdvisorSessionRunner, type PostReviewResult, type PreReviewResult } from '../advisor/index.js';
import type { CliOverrides, Config, ModelRoleName } from '../config.js';
import { isFlexVariant, resolveRole, resolveSession, resolveVerify } from '../config.js';
import { classifyFailure, makeClassified, type ErrorCategory, type FailureEvidence } from '../classify.js';
import { changedFilesSince, commitAll, commitExactTree, createCheckpoint, currentBranch, dirtyFiles, EMPTY_TREE_SHA, git, guardGitignore, headSha, restoreCheckpoint, worktreeRevision, type CommitOutcome } from '../git.js';
import { fireHook, type HookName } from '../hooks.js';
import { buildRepoMap } from '../repomap.js';
import { notifySlack, slackProject, type SlackEvent } from '../slack.js';
import { contractsFor, findCycle, splitDepth } from '../graph.js';
import type { Logger } from '../logger.js';
import type { Paths } from '../paths.js';
import { parseRoadmap, patchRoadmapFile, statusFromMarkers } from '../roadmap.js';
import { parseResultBlock } from '../result.js';
import type { SessionOutcome } from '../session.js';
import type { SymphonyStore, TaskRow } from '../store/index.js';
import { discoverTasks, parseFrontMatter, type Task } from '../tasks.js';
import { UsageError, ensureDir, nowIso, sleep, squash, stamp } from '../util.js';
import { runVerify } from '../verify.js';
import { buildContextPack, consumeSteeringForPack, evidenceOnlyPrompt } from './context.js';
import {
  buildExecutionPrompt,
  buildFinishBoundaryPrompt,
  buildRepairPrompt,
  buildStartBoundaryPrompt,
  buildTimeoutCheckPrompt,
  parseBoundaryResponse,
  type BoundaryResponse,
} from './boundary.js';
import { applyPivotProposal, validatePivotProposal, type PivotProposal } from './pivot.js';
import { performKillAndRerun, TimeoutCheckMonitor, parseTimeoutVerdict, type CheckVerdictEnvelope } from '../monitors/timeout-check.js';
import { isCriticalWatchEvent } from '../monitors/watch.js';

export * from './context.js';
export * from './boundary.js';
export * from './pivot.js';

export interface RunControl {
  pauseRequested: boolean;
  wrapUpRequested: boolean;
  stopRequested: boolean;
  forceStopRequested: boolean;
  pauseAtTask?: string;
  active?: AgentSessionHandle | null;
  onWatchEvent?: (type: string, message: string) => void;
}

export function newRunControl(): RunControl {
  return { pauseRequested: false, wrapUpRequested: false, stopRequested: false, forceStopRequested: false, active: null };
}

export interface RalphFlags {
  from?: string;
  to?: string;
  only?: string[];
  retry?: boolean;
  clearHalt?: boolean;
  dryRun?: boolean;
  maxTasks?: number;
  maxIterations?: number;
}

export interface RalphRunOptions {
  paths: Paths;
  config: Config;
  store: SymphonyStore;
  runId: string;
  taskSet: string;
  cli?: CliOverrides;
  flags?: RalphFlags;
  log: Logger;
  control?: RunControl;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface RalphHalt {
  category: string;
  reason: string;
  taskId?: string;
}

export interface RalphRunResult {
  exitCode: number;
  status: 'done' | 'paused' | 'halted' | 'stopped' | 'error';
  halt?: RalphHalt;
  processed: number;
  reason?: string;
}

interface RunCtx extends RalphRunOptions {
  control: RunControl;
  flags: RalphFlags;
  goal: string;
  tasks: Task[];
  taskBodies: Map<string, string>;
  exclude: string[];
}

// ── Task loading & sync ────────────────────────────────────────────────────────

function extractHumanOverride(task: Task): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const key of ['role', 'provider', 'model', 'modelProvider', 'variant', 'verify', 'timeoutMin']) {
    const v = task.meta?.[key];
    if (v !== undefined && v !== '') out[key] = v;
  }
  return Object.keys(out).length ? out : null;
}

function loadAndSyncTasks(ctx: Pick<RunCtx, 'paths' | 'config' | 'store' | 'taskSet'>): { tasks: Task[]; bodies: Map<string, string> } {
  const { paths, store, taskSet } = ctx;
  if (!existsSync(paths.roadmap)) {
    throw new UsageError(`${paths.roadmap} is missing (run: symphony init)`, 4);
  }
  let roadmap;
  try { roadmap = parseRoadmap(readFileSync(paths.roadmap, 'utf8')); }
  catch (e) { throw new UsageError(`${paths.roadmap}: ${(e as Error).message}`, 4); }
  const { tasks } = discoverTasks(paths, roadmap);
  const bodies = new Map<string, string>();
  for (const t of tasks) {
    if (t.taskFile && existsSync(t.taskFile)) {
      bodies.set(t.id, parseFrontMatter(readFileSync(t.taskFile, 'utf8')).body);
    }
  }
  const contracts = contractsFor(tasks, bodies);
  // Seed all task rows before adding edges. Otherwise a forward reference creates
  // a placeholder that looks like an existing task with a user-approved pivot.
  store.transaction(() => {
    const newTasks: string[] = [];
    for (const t of tasks) {
      const existing = store.getTask(t.id, taskSet);
      const placeholder = existing?.sort_order === 9999 && existing.title === t.id && !existing.task_file;
      const bullet = roadmap.bullets.find((b) => b.id === t.id);
      const markerStatus = bullet ? statusFromMarkers(bullet) : 'pending';
      const seeded = existing && !placeholder;
      store.upsertTask({
        id: t.id,
        taskSet,
        title: t.title,
        phase: t.phase,
        sortOrder: seeded ? existing.sort_order : t.order,
        status: seeded ? existing.status : (markerStatus === 'accepted' || markerStatus === 'done' ? markerStatus : 'pending'),
        taskFile: t.taskFileRel ?? null,
        humanOverride: extractHumanOverride(t),
      });
      if (!seeded) newTasks.push(t.id);
    }
    for (const id of newTasks) store.setTaskDependencies(taskSet, id, contracts.get(id)?.dependsOn ?? []);
  });
  return { tasks, bodies };
}

function taskBody(ctx: RunCtx, task: Task): string {
  return ctx.taskBodies.get(task.id) ?? (task.taskFile && existsSync(task.taskFile) ? parseFrontMatter(readFileSync(task.taskFile, 'utf8')).body : '');
}

function roadmapGoal(ctx: RunCtx): string {
  const firstLines = ctx.tasks.slice(0, 6).map((t) => `${t.id} ${t.title}`).join('; ');
  return `Complete the roadmap for ${basename(ctx.paths.root)}: ${firstLines}. Preserve existing behaviour and deterministic acceptance gates.`;
}

// ── Outcome / classification helpers ───────────────────────────────────────────

function outcomeEvidence(outcome: SessionOutcome): FailureEvidence {
  return {
    apiErrorCategories: outcome.hints.apiErrorCategories,
    errorTexts: outcome.hints.errorTexts,
    resultOk: outcome.result.ok,
    resultSubtype: outcome.result.errorSubtype,
    resultText: outcome.result.text,
    sawResult: outcome.sawResult,
    sawError: outcome.sawError,
    httpStatus: outcome.hints.httpStatus,
    retryable: outcome.hints.retryable,
    retryAfterSec: outcome.hints.retryAfterSec,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    spawnError: outcome.spawnError,
    stderrTail: outcome.stderrTail,
    timedOut: outcome.timedOut,
    stalled: outcome.stalled,
    interrupted: outcome.interrupted,
  };
}

export function retryDelayMs(config: Config['retry'], retryIndex: number, retryAfterSec?: number): number {
  if (config.honorRetryAfter && retryAfterSec !== undefined && retryAfterSec >= 0) return Math.min(config.maxSec, retryAfterSec) * 1000;
  const base = config.baseSec * Math.pow(config.factor, Math.max(0, retryIndex - 1));
  const capped = Math.min(config.maxSec, base);
  const jitter = capped * config.jitter * Math.random();
  return Math.max(0, Math.round((capped + jitter) * 1000));
}

function fatalCategory(config: Config, category: ErrorCategory): boolean {
  return config.halt.onCategories.includes(category);
}

function addEvent(ctx: RunCtx, input: { taskId?: string; sessionId?: string; type: string; level?: string; message: string; payload?: unknown }): void {
  ctx.store.addEvent({
    runId: ctx.runId,
    taskSet: ctx.taskSet,
    taskId: input.taskId ?? null,
    sessionId: input.sessionId ?? null,
    type: input.type,
    level: input.level ?? 'info',
    message: input.message,
    payload: input.payload,
  });
  if (isCriticalWatchEvent(input.type, input.message)) {
    try { ctx.control.onWatchEvent?.(input.type, input.message); } catch { /* ignore */ }
  }
}

async function slackNotify(ctx: RunCtx, event: SlackEvent, title: string, lines: string[] = [], taskId?: string): Promise<void> {
  if (!ctx.config.slack.enabled) return;
  try {
    await notifySlack(ctx.config.slack, {
      event,
      title,
      lines,
      project: slackProject(ctx.config.slack, ctx.paths.root),
      ...(taskId ? { taskId } : {}),
    } as never, {}, (m) => ctx.log.warn(m));
  } catch (e) {
    ctx.log.warn(`slack ${event}: ${(e as Error).message}`);
  }
}

function fireLifecycleHook(ctx: RunCtx, name: HookName, vars: Record<string, string>): void {
  fireHook(ctx.config, name, { SYMPHONY_ROOT: ctx.paths.root, ...vars }, (m) => ctx.log.warn(m));
}

function haltResult(ctx: RunCtx, halt: RalphHalt, exitCode = 3, processed = 0): RalphRunResult {
  addEvent(ctx, { taskId: halt.taskId, type: 'halt', level: 'error', message: `${halt.category}: ${halt.reason}` });
  fireLifecycleHook(ctx, 'onHalt', {
    SYMPHONY_TASK: halt.taskId ?? '',
    SYMPHONY_CATEGORY: halt.category,
    SYMPHONY_REASON: halt.reason,
    SYMPHONY_EXIT: String(exitCode),
  });
  void slackNotify(ctx, 'halt', `Halted: ${halt.category}`, [halt.reason, ...(halt.taskId ? [halt.taskId] : [])], halt.taskId);
  return { exitCode, status: 'halted', halt, processed };
}

// ── Flex handling ──────────────────────────────────────────────────────────────

export interface FlexDecision {
  action: 'wait' | 'standard' | 'block' | 'fail';
  standardVariant?: string;
  waitMs?: number;
}

export function isFlexCapacityFailure(category: ErrorCategory, message: string): boolean {
  if (category === 'rate_limit' || category === 'overloaded' || category === 'server') return true;
  if ((category === 'model' || category === 'config') && /flex|capacity|endpoints?/i.test(message)) return true;
  return false;
}

/** Pure policy resolution for a flex capacity failure (explicit spend safety). */
export function resolveFlexDecision(config: Config, variant: string | undefined, category: ErrorCategory, message: string): FlexDecision {
  if (!isFlexCapacityFailure(category, message)) return { action: 'fail' };
  const v = variant?.trim();
  const isFlex = Boolean(v && ((config.flex.variantPrefix && v.startsWith(config.flex.variantPrefix)) || config.flex.variants.includes(v)));
  if (!isFlex) return { action: 'fail' };
  if (config.flex.onUnavailable === 'block') return { action: 'block' };
  const standardVariant = config.flex.standardVariant
    ?? (v && config.flex.variantPrefix && v.startsWith(config.flex.variantPrefix) ? v.slice(config.flex.variantPrefix.length) : v);
  if (config.flex.onUnavailable === 'standard') return { action: 'standard', standardVariant };
  if (config.flex.maxWaitMin > 0) {
    return { action: 'wait', waitMs: config.flex.maxWaitMin * 60_000, standardVariant };
  }
  return { action: 'wait', waitMs: 0, standardVariant };
}

function applyStandardVariant(config: Config, variant: string | undefined, standardVariant: string | undefined): string | undefined {
  return standardVariant ?? config.flex.standardVariant ?? (variant && config.flex.variantPrefix && variant.startsWith(config.flex.variantPrefix) ? variant.slice(config.flex.variantPrefix.length) : variant);
}

// ── Auxiliary session helper ───────────────────────────────────────────────────

interface AuxResult {
  ok: boolean;
  text: string;
  costUsd?: number;
  error?: string;
  fatal?: { category: string; reason: string };
}

function makeRunner(ctx: RunCtx, opts: { retry?: boolean } = {}): AdvisorSessionRunner {
  return async (req): Promise<AdvisorSessionResult> => {
    const attempts = opts.retry === false ? 1 : Math.max(1, ctx.config.retry.maxAttempts);
    let lastError = '';
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const res = await runAgentSession({
        paths: ctx.paths,
        config: ctx.config,
        store: ctx.store,
        runId: ctx.runId,
        taskSet: ctx.taskSet,
        taskId: req.taskId ?? null,
        fixtureTaskId: req.taskId ?? req.kind,
        kind: req.kind,
        role: req.role,
        prompt: req.prompt,
        readOnly: true,
        timeoutMin: req.timeoutMin,
        cli: ctx.cli,
        env: ctx.env,
        log: ctx.log,
      });
      if (res.outcome.result.ok) {
        return { ok: true, text: res.outcome.result.text || res.outcome.allText, costUsd: res.outcome.costUsd };
      }
      const classified = classifyFailure(outcomeEvidence(res.outcome), ctx.config.halt.onCategories);
      lastError = `${classified.category}: ${classified.message}`;
      if (fatalCategory(ctx.config, classified.category)) return { ok: false, text: res.outcome.result.text || res.outcome.allText, costUsd: res.outcome.costUsd, error: lastError };
      if (!classified.transient || attempt >= attempts) return { ok: false, text: res.outcome.result.text || res.outcome.allText, costUsd: res.outcome.costUsd, error: lastError };
      await sleep(retryDelayMs(ctx.config.retry, attempt, classified.retryAfterSec), ctx.signal);
    }
    return { ok: false, text: '', error: lastError || 'auxiliary session failed' };
  };
}

function makeReadOnlyRunner(ctx: RunCtx, role: ModelRoleName): (kind: string, prompt: string, taskId: string, timeoutMin?: number) => Promise<AuxResult> {
  return async (kind, prompt, taskId, timeoutMin) => {
    const runner = makeRunner(ctx);
    const res = await runner({ kind: kind as never, role, prompt, taskId, timeoutMin });
    return res.ok ? res : { ...res, fatal: { category: kind.startsWith('advisor') ? 'advisor_unavailable' : 'ralph_unavailable', reason: res.error ?? 'auxiliary session unavailable' } };
  };
}

function evidenceMode(config: Config, role: ModelRoleName): boolean {
  const spec = resolveRole(config, role);
  return spec.provider === 'fake';
}

// ── Fingerprint & stall ────────────────────────────────────────────────────────

export function progressFingerprint(root: string, verifyOk: boolean, exclude: string[]): string {
  const rev = worktreeRevision(root, exclude);
  return createHash('sha256').update(JSON.stringify({
    head: headSha(root) ?? '',
    tree: rev?.tree ?? '',
    dirty: rev?.dirty ?? false,
    verify: verifyOk,
  })).digest('hex');
}

export function evaluateStall(prev: string | null | undefined, prevRepeats: number, next: string, maxRepeats: number): { stalled: boolean; repeats: number } {
  if (prev && prev === next) {
    const repeats = prevRepeats + 1;
    return { stalled: repeats >= maxRepeats, repeats };
  }
  return { stalled: false, repeats: 0 };
}

// ── Candidate tree / approval binding ─────────────────────────────────────────

export function candidateTreeForReview(paths: Paths, config: Config, taskId: string, taskRow: TaskRow | undefined): { tree: string; ref?: string } | undefined {
  if (config.git.checkpointMode === 'ref') {
    const refs: string[] = [];
    if (taskRow?.checkpoint_ref) refs.push(taskRow.checkpoint_ref);
    const prefix = `refs/symphony/checkpoints/${taskId.replace(/[^A-Za-z0-9._-]+/g, '-')}/`;
    const listed = git(paths.root, ['for-each-ref', '--sort=-creatordate', '--format=%(refname)', prefix]);
    if (listed.code === 0 && listed.stdout) refs.push(...listed.stdout.split('\n').filter(Boolean));
    for (const ref of refs) {
      const tree = git(paths.root, ['rev-parse', '--verify', `${ref}^{tree}`]);
      if (tree.code === 0 && tree.stdout) return { tree: tree.stdout, ref };
    }
  }
  // Candidate tree must be the exact tree the final commit will land (including tracked docs).
  const rev = worktreeRevision(paths.root);
  if (rev) return { tree: rev.tree };
  const head = headSha(paths.root);
  if (!head) return undefined;
  const headTree = git(paths.root, ['rev-parse', `${head}^{tree}`]);
  return headTree.code === 0 && headTree.stdout ? { tree: headTree.stdout } : undefined;
}

export function diffForReview(root: string, baseSha: string | null | undefined, candidateTree: string): string {
  const base = baseSha?.trim() || EMPTY_TREE_SHA;
  const diff = git(root, ['diff', '--no-color', base, candidateTree]);
  if (diff.code === 0) return diff.stdout;
  // Fallback for trees that need `git diff-tree`.
  const fallback = git(root, ['diff-tree', '-p', '--no-commit-id', base, candidateTree]);
  return fallback.code === 0 ? fallback.stdout : '';
}

/** Verify the candidate tree still equals the approved tree hash; invalidates approval on drift. */
export function verifyApprovedTree(
  store: SymphonyStore,
  paths: Paths,
  config: Config,
  taskId: string,
  taskSet: string,
): { ok: boolean; currentTree?: string; approvedTree?: string; invalidated: boolean } {
  const row = store.getTask(taskId, taskSet);
  const approvedTree = row?.approved_tree_sha ?? undefined;
  if (!approvedTree) return { ok: false, invalidated: false };
  // Check the live worktree tree (any file drift invalidates) and, in ref mode, the candidate ref tree.
  const worktree = worktreeRevision(paths.root)?.tree;
  let refCandidate: string | undefined;
  if (config.git.checkpointMode === 'ref') {
    if (row?.checkpoint_ref) {
      const resolved = git(paths.root, ['rev-parse', '--verify', `${row.checkpoint_ref}^{tree}`]);
      refCandidate = resolved.code === 0 ? resolved.stdout : '__missing_checkpoint_ref__';
    } else {
      refCandidate = candidateTreeForReview(paths, config, taskId, row)?.tree;
    }
  }
  const currentTree = worktree ?? (refCandidate === '__missing_checkpoint_ref__' ? undefined : refCandidate);
  const drifted = (worktree !== approvedTree)
    || refCandidate === '__missing_checkpoint_ref__'
    || (refCandidate !== undefined && refCandidate !== approvedTree);
  if (!currentTree || drifted) {
    store.updateTask(taskId, taskSet, { approved_tree_sha: null });
    store.addEvent({
      runId: null,
      taskSet,
      taskId,
      type: 'error',
      level: 'error',
      message: `Advisor approval invalidated for ${taskId}: candidate tree drifted from approved ${approvedTree.slice(0, 12)} to ${(worktree ?? refCandidate ?? 'unknown').slice(0, 12)}`,
    });
    return { ok: false, ...(currentTree ? { currentTree } : {}), approvedTree, invalidated: true };
  }
  return { ok: true, currentTree, approvedTree, invalidated: false };
}

// ── TimeoutCheck-wrapped execution ────────────────────────────────────────────

interface ExecutionResult {
  outcome: SessionOutcome;
  sessionId: string;
  blockedReason?: string;
  timeoutKills: number;
  providerResultOk: boolean;
  text: string;
  summary: string;
  reportedStatus: 'done' | 'continue' | 'blocked' | 'failed';
  costUsd?: number;
}

function timeoutEvidence(ctx: RunCtx, sessionId: string, handle: AgentSessionHandle, startedAt: number, lastCheckEvents: number): string {
  const events = ctx.store.listEvents({ runId: ctx.runId, sessionId, limit: 500 });
  const recent = events.slice(-40).map((e) => `${e.created_at} [${e.type}] ${squash(e.message, 220)}`).join('\n');
  const diffStat = git(ctx.paths.root, ['diff', '--stat']).stdout;
  const dirty = dirtyFiles(ctx.paths.root).slice(0, 20).join('\n');
  const alive = handle.pid ? (() => { try { process.kill(handle.pid, 0); return true; } catch { return false; } })() : false;
  return [
    `Session: ${sessionId} · elapsed ${Math.round((Date.now() - startedAt) / 1000)}s · pid ${handle.pid ?? 'unknown'} alive=${alive}`,
    `Stream events since previous check: ${Math.max(0, events.length - lastCheckEvents)}`,
    `Worktree diff stat:\n${diffStat || '(clean)'}`,
    `Dirty files:\n${dirty || '(none)'}`,
    `Recent stream events (last 40):\n${recent || '(none)'}`,
  ].join('\n\n');
}

async function runExecutionWithTimeoutCheck(
  ctx: RunCtx,
  task: Task,
  parentRow: TaskRow,
  item: TaskRow,
  role: ModelRoleName | undefined,
  prompt: string,
  opts: { kind?: 'execution' | 'nudge'; variantOverride?: string; timeoutMin?: number } = {},
): Promise<ExecutionResult> {
  let timeoutKills = 0;
  let reruns = 0;

  const runAttempt = async (): Promise<ExecutionResult> => {
    let effectivePrompt = prompt;
    if (reruns > 0) {
      const diagnoses = ctx.store.listNotes({ taskSet: ctx.taskSet, category: 'timeout_diagnosis', limit: 5 })
        .filter((n) => n.task_id === task.id || n.task_id === item.id);
      if (diagnoses.length) {
        effectivePrompt = `${prompt}\n\n## Previous timeoutCheck diagnosis (fresh rerun)\n${diagnoses.map((n) => `- ${n.title}: ${n.content}`).join('\n')}`;
      }
    }
    const cliOverride: CliOverrides = {
      ...(ctx.cli ?? {}),
      ...(opts.variantOverride ? { variant: opts.variantOverride } : {}),
    };
    const handle = launchAgentSession({
      paths: ctx.paths,
      config: ctx.config,
      store: ctx.store,
      runId: ctx.runId,
      taskSet: ctx.taskSet,
      taskId: item.id,
      fixtureTaskId: item.id,
      kind: opts.kind ?? 'execution',
      // Ralph/Advisor recommendations are dynamic assignments: human front matter always wins.
      assignedRole: item.assigned_role ?? role ?? parentRow.assigned_role ?? undefined,
      prompt: effectivePrompt,
      task,
      cli: cliOverride,
      env: ctx.env,
      ...(opts.timeoutMin !== undefined ? { timeoutMin: opts.timeoutMin } : {}),
      log: ctx.log,
    });
    ctx.control.active = handle;
    const startedAt = Date.now();
    const checkAbort = new AbortController();
    let rerunRequested = false;
    let blockedReason: string | undefined;
    let lastCheckEvents = 0;

    let monitor: TimeoutCheckMonitor | undefined;
    if (ctx.config.timeoutCheck.enabled) {
      monitor = new TimeoutCheckMonitor({
        initialDelayMin: ctx.config.timeoutCheck.initialDelayMin,
        intervalMin: ctx.config.timeoutCheck.intervalMin,
        timeoutMin: ctx.config.timeoutCheck.timeoutMin,
        maxRerunsOnKill: ctx.config.timeoutCheck.maxRerunsOnKill,
        buildEvidence: () => {
          const ev = timeoutEvidence(ctx, handle.id, handle, startedAt, lastCheckEvents);
          lastCheckEvents = ctx.store.listEvents({ runId: ctx.runId, sessionId: handle.id, limit: 500 }).length;
          return ev;
        },
        runCheck: async ({ evidence }) => {
          try {
            const res = await runAgentSession({
              paths: ctx.paths,
              config: ctx.config,
              store: ctx.store,
              runId: ctx.runId,
              taskSet: ctx.taskSet,
              taskId: item.id,
              fixtureTaskId: 'timeout_check',
              signal: checkAbort.signal,
              kind: 'timeout_check',
              role: ctx.config.timeoutCheck.role,
              prompt: evidenceMode(ctx.config, ctx.config.timeoutCheck.role)
                ? evidenceOnlyPrompt(buildTimeoutCheckPrompt(evidence), evidence)
                : buildTimeoutCheckPrompt(evidence),
              readOnly: true,
              timeoutMin: ctx.config.timeoutCheck.timeoutMin,
              log: ctx.log,
            });
            return { ok: res.outcome.result.ok, text: res.outcome.result.text || res.outcome.allText, ...(res.outcome.result.ok ? {} : { error: res.outcome.result.errorSubtype }) };
          } catch (e) {
            return { ok: false, text: (e as Error).message };
          }
        },
        onInconclusive: (check, parsed) => {
          addEvent(ctx, {
            taskId: item.id,
            sessionId: handle.id,
            type: 'timeout_check',
            level: 'warning',
            message: `timeoutCheck #${check.check_seq} inconclusive: ${parsed.diagnosis}`,
            payload: { verdict: 'inconclusive', check_seq: check.check_seq },
          });
          if ((monitor?.inconclusiveStreak ?? 0) >= 2) {
            addEvent(ctx, {
              taskId: item.id,
              sessionId: handle.id,
              type: 'watch',
              level: 'warning',
              message: `timeoutCheck has ${monitor?.inconclusiveStreak} consecutive inconclusive checks; execution continues but health monitoring is degraded`,
            });
          }
        },
        onVerdict: async (check, parsed) => {
          addEvent(ctx, {
            taskId: item.id,
            sessionId: handle.id,
            type: 'timeout_check',
            level: parsed.verdict === 'healthy' ? 'info' : 'warning',
            message: `timeoutCheck #${check.check_seq} verdict ${parsed.verdict}: ${parsed.diagnosis}`,
            payload: { verdict: parsed.verdict, check_seq: check.check_seq },
          });
          if (parsed.verdict === 'healthy' || parsed.verdict === 'inconclusive') return;
          monitor?.stop();
          const block = parsed.verdict === 'block';
          await performKillAndRerun({
            diagnosis: parsed.diagnosis,
            priorReruns: reruns,
            maxReruns: ctx.config.timeoutCheck.maxRerunsOnKill,
            blockOnly: block,
            checkpoint: () => createCheckpoint(ctx.paths.root, task.id, `timeout-${handle.id}`)?.ref,
            kill: () => handle.kill(block ? 'interrupt' : 'timeout'),
            awaitExit: async () => {
              const { outcome } = await handle.done;
              if (outcome.shutdownError) throw new Error(outcome.shutdownError);
            },
            recordDiagnosis: ({ diagnosis, checkpointRef }) => {
              timeoutKills += 1;
              const title = `timeoutCheck ${block ? 'blocked' : 'killed'} ${item.id}`;
              ctx.store.updateTask(item.id, ctx.taskSet, { timeout_kills: (ctx.store.getTask(item.id, ctx.taskSet)?.timeout_kills ?? 0) + 1 });
              ctx.store.addNote({
                taskSet: ctx.taskSet, taskId: task.id, sessionId: handle.id,
                category: 'timeout_diagnosis', title,
                content: `${diagnosis}\nCheckpoint: ${checkpointRef}`,
                tags: ['timeoutCheck'], importance: 3,
              });
              addEvent(ctx, { taskId: item.id, sessionId: handle.id, type: 'timeout_check', level: 'warning', message: `${title}: ${diagnosis} · checkpoint ${checkpointRef}` });
              void slackNotify(ctx, 'timeoutCheck', title, [diagnosis, `checkpoint ${checkpointRef}`], item.id);
            },
            rerun: () => { rerunRequested = true; },
            block: (reason) => { blockedReason = reason; },
          });
        },
      });
      monitor.start(handle.id);
    }

    const res = await handle.done.finally(async () => {
      if (ctx.control.active === handle) ctx.control.active = null;
      monitor?.stop();
      if (monitor?.isInFlight) checkAbort.abort();
      await monitor?.drain();
    });
    if (res.outcome.shutdownError) {
      ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary: res.outcome.shutdownError });
      throw new UsageError(`Cannot verify provider shutdown; refusing further work: ${res.outcome.shutdownError}`, 3);
    }
    const text = res.outcome.result.text || res.outcome.allText || '';
    const block = parseResultBlock(text);
    let reportedStatus: ExecutionResult['reportedStatus'];
    if (res.outcome.timedOut || res.outcome.interrupted) reportedStatus = 'failed';
    else if (block) reportedStatus = block.status;
    else reportedStatus = res.outcome.result.ok ? 'done' : 'failed';
    const summary = block?.summary || squash(text || res.outcome.stderrTail || res.outcome.result.errorSubtype || reportedStatus, 500);
    const base: ExecutionResult = {
      outcome: res.outcome,
      sessionId: handle.id,
      timeoutKills,
      providerResultOk: res.outcome.result.ok,
      text,
      summary,
      reportedStatus,
      costUsd: res.outcome.costUsd,
      ...(blockedReason ? { blockedReason } : {}),
    };
    if (blockedReason) return base;
    if (rerunRequested) {
      reruns += 1;
      const next = await runAttempt();
      return next;
    }
    return base;
  };

  return runAttempt();
}

// ── Checkpointing / verify / acceptance ────────────────────────────────────────

function renderCommitMessage(template: string, id: string, title: string, status: string): string {
  return template.replace(/\{id\}/g, id).replace(/\{title\}/g, title).replace(/\{status\}/g, status);
}

function checkpointSlice(
  ctx: RunCtx,
  task: Task,
  item: TaskRow,
  sliceIndex: number,
  done: boolean,
  expectedBranch: string,
): { commit?: CommitOutcome; checkpointRef?: string } {
  if (ctx.config.git.checkpointMode === 'ref') {
    // Checkpoints snapshot the full worktree (including tracked roadmap/task docs) so the candidate
    // tree reviewed by the Advisor is not missing tracked files and finalization lands that exact tree.
    const cp = createCheckpoint(ctx.paths.root, task.id, `slice-${sliceIndex}`);
    if (cp) ctx.store.updateTask(task.id, ctx.taskSet, { checkpoint_ref: cp.ref });
    return cp ? { checkpointRef: cp.ref } : {};
  }
  if (!ctx.config.git.commitPerSession) return {};
  const status = done ? 'done' : 'continue';
  const message = renderCommitMessage(ctx.config.git.commitMessageTemplate, item.id, item.title, status);
  const commit = commitAll(ctx.paths.root, message, (m) => ctx.log.warn(m), {
    autoIgnoreUntracked: ctx.config.git.autoIgnoreUntracked,
    extraIgnore: ctx.config.git.extraIgnore,
    expectedBranch,
  });
  return { commit };
}

async function verifyAndGate(
  ctx: RunCtx,
  task: Task,
  item: TaskRow,
  sessionId: string | undefined,
  baseSha: string | undefined,
  variantOverride?: string,
): Promise<{ ok: boolean; blocked: boolean; verifyOk: boolean; verifySummary: string; gateSummary: string; reason?: string }> {
  const verifySpec = resolveVerify(ctx.config, task, ctx.paths.root);
  let verifyOk = true;
  let verifySummary = 'no verify command configured';
  const runVerifyFn = (cmd: string, timeoutMs: number, env?: Record<string, string>) => runVerify(ctx.paths.root, cmd, timeoutMs, env);
  if (verifySpec) {
    const timeoutMs = Math.max(1000, Math.round(verifySpec.timeoutMin * 60_000));
    let res = await runVerifyFn(verifySpec.command, timeoutMs);
    if (!res.ok && ctx.config.verify.repair && ctx.config.verify.repairAttempts > 0) {
      for (let attempt = 1; attempt <= ctx.config.verify.repairAttempts; attempt++) {
        addEvent(ctx, { taskId: item.id, type: 'status', message: `verify failed (exit ${res.code ?? 'none'}); starting repair session ${attempt}/${ctx.config.verify.repairAttempts}` });
        const changed = git(ctx.paths.root, ['diff', '--name-only', baseSha || 'HEAD']).stdout.split('\n').filter(Boolean);
        const prompt = buildRepairPrompt({
          taskId: item.id,
          taskTitle: item.title,
          taskSpec: taskBody(ctx, task),
          verifyCommand: verifySpec.command,
          verifyOutput: res.output,
          changedFiles: changed,
        });
        const repair = await launchAgentSession({
          paths: ctx.paths,
          config: ctx.config,
          store: ctx.store,
          runId: ctx.runId,
          taskSet: ctx.taskSet,
          taskId: item.id,
          fixtureTaskId: item.id,
          kind: 'verify_repair',
          assignedRole: item.assigned_role ?? undefined,
          prompt,
          task,
          cli: { ...(ctx.cli ?? {}), ...(variantOverride ? { variant: variantOverride } : {}) },
          env: ctx.env,
          log: ctx.log,
        }).done;
        if (!repair.outcome.result.ok) break;
        res = await runVerifyFn(verifySpec.command, timeoutMs);
        if (res.ok) break;
      }
    }
    verifyOk = res.ok;
    verifySummary = `${verifySpec.command}: ${res.ok ? 'pass' : `fail (exit ${res.code ?? 'none'})`}${res.output ? ` — ${squash(res.output, 300)}` : ''}`;
    ctx.store.addEvent({
      runId: ctx.runId,
      taskSet: ctx.taskSet,
      taskId: item.id,
      sessionId: sessionId ?? null,
      type: 'status',
      level: res.ok ? 'info' : 'error',
      message: `verify ${res.ok ? 'passed' : 'failed'}: ${verifySpec.command}`,
    });
  }

  // Structured acceptance gates (deterministic + revision-bound human approvals).
  const body = taskBody(ctx, task);
  const read = parseAcceptanceSpec(body);
  let gateSummary = '';
  let blocked = false;
  let ok = verifyOk;
  let reason: string | undefined;
  if (read.errors.length) {
    // Malformed acceptance blocks must fail closed rather than falling back to legacy behaviour.
    ok = false;
    blocked = true;
    reason = `invalid acceptance specification: ${read.errors.join('; ')}`;
    gateSummary = reason;
    addEvent(ctx, { taskId: item.id, sessionId, type: 'error', level: 'error', message: `task ${item.id}: ${reason}` });
  } else if (read.spec) {
    const revision = worktreeRevision(ctx.paths.root, acceptanceExcludes(ctx.paths));
    if (!revision) throw new UsageError('could not snapshot worktree revision for acceptance gates');
    const evaluation = await evaluateAcceptance({
      paths: ctx.paths,
      task,
      spec: read.spec,
      config: ctx.config,
      taskBaseSha: baseSha,
      revision,
      log: ctx.log,
      store: ctx.store,
      taskSet: ctx.taskSet,
      runVerify: runVerifyFn,
      changedFiles: (base) => changedFilesSince(ctx.paths.root, base, ctx.exclude),
      verifyRetries: ctx.config.verify.retries,
      repair: undefined,
    });
    gateSummary = evaluation.results.map((r) => `${r.criterionId}/${r.gate}:${r.status}`).join(', ');
    if (!evaluation.decision.accepted) {
      ok = false;
      if (evaluation.decision.status === 'pending_human') blocked = true;
      reason = `acceptance ${evaluation.decision.status}: ${evaluation.decision.reasons.join('; ')}`;
      addEvent(ctx, {
        taskId: item.id,
        sessionId: sessionId,
        type: 'status',
        level: 'warning',
        message: reason,
      });
    } else {
      ok = verifyOk;
    }
  }
  return { ok, blocked, verifyOk, verifySummary, gateSummary, ...(reason ? { reason } : {}) };
}

// ── Task execution ─────────────────────────────────────────────────────────────

interface TaskOutcome {
  kind: 'done' | 'blocked' | 'failed' | 'paused' | 'halted';
  halt?: RalphHalt;
  summary?: string;
}

function pendingSubtasks(ctx: RunCtx, parentId: string): TaskRow[] {
  return ctx.store.listTasks(ctx.taskSet)
    .filter((t) => t.parent_id === parentId && !['done', 'accepted', 'superseded'].includes(t.status))
    .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
}

/** Split pending subtasks into dependency-ready and still-waiting sets. */
function selectReadySubtasks(ctx: RunCtx, parentId: string): {
  pending: TaskRow[];
  ready: TaskRow[];
  waiting: Array<{ id: string; unmet: string[] }>;
} {
  const pending = pendingSubtasks(ctx, parentId);
  const ready: TaskRow[] = [];
  const waiting: Array<{ id: string; unmet: string[] }> = [];
  for (const t of pending) {
    const deps = ctx.store.getTaskDependencies(ctx.taskSet, t.id);
    const unmet = deps.filter((d) => {
      const dep = ctx.store.getTask(d, ctx.taskSet);
      return !dep || !['done', 'accepted', 'superseded'].includes(dep.status);
    });
    if (unmet.length) waiting.push({ id: t.id, unmet });
    else ready.push(t);
  }
  return { pending, ready, waiting };
}

function createBoundarySubtasks(ctx: RunCtx, parentId: string, subtasks: BoundaryResponse['subtasks']): string[] {
  if (!subtasks.length) return [];
  const existing = ctx.store.listTasks(ctx.taskSet).filter((t) => t.parent_id === parentId).length;
  const remaining = Math.max(0, ctx.config.ralph.maxSubtasksPerTask - existing);
  if (remaining === 0) return [];
  const proposal: PivotProposal = {
    subtasks: subtasks.slice(0, remaining).map((s) => ({ ...s, parent_id: parentId })),
  };
  const res = applyPivotProposal(ctx.store, ctx.taskSet, proposal, {
    parentTaskId: parentId,
    maxSubtaskDepth: ctx.config.limits.maxSubtaskDepth,
    maxSubtasksPerTask: remaining,
    allowNonPendingParent: true,
    recordDecision: false,
  });
  if (!res.ok) {
    addEvent(ctx, { taskId: parentId, type: 'error', level: 'warning', message: `Start boundary subtasks rejected: ${res.reason ?? res.issues.join('; ')}` });
    return [];
  }
  return res.applied?.subtasks ?? [];
}

/** Recompute execution order from current SQLite sort_order + dependencies (mid-run pivots apply). */
function currentTopoOrder(ctx: RunCtx): Task[] {
  const taskById = new Map(ctx.tasks.map((t) => [t.id, t]));
  const sortOrder = (id: string): number => ctx.store.getTask(id, ctx.taskSet)?.sort_order ?? taskById.get(id)?.order ?? 0;
  const base = [...ctx.tasks].sort((a, b) => sortOrder(a.id) - sortOrder(b.id) || a.order - b.order || a.id.localeCompare(b.id));
  const known = new Set(base.map((t) => t.id));
  const depMap = new Map(base.map((t) => [t.id, ctx.store.getTaskDependencies(ctx.taskSet, t.id).filter((d) => known.has(d))]));
  const ordered: Task[] = [];
  const remaining = [...base];
  const placed = new Set<string>();
  while (remaining.length) {
    const idx = remaining.findIndex((t) => (depMap.get(t.id) ?? []).every((d) => placed.has(d)));
    if (idx < 0) { ordered.push(...remaining); break; }
    const [next] = remaining.splice(idx, 1);
    ordered.push(next);
    placed.add(next.id);
  }
  return ordered;
}

/** Preserve unsuccessful edits before allowing a different task into this checkout. */
function isolateFailedWork(ctx: RunCtx, task: Task): string | undefined {
  const row = ctx.store.getTask(task.id, ctx.taskSet);
  if (!row?.pre_task_ref || !row.branch || currentBranch(ctx.paths.root) !== row.branch) {
    return `Cannot establish checkout ownership for ${task.id}; leaving worktree untouched`;
  }
  const failed = createCheckpoint(ctx.paths.root, task.id, `failed-${stamp()}`);
  if (!failed) return `Could not preserve failed work for ${task.id}; leaving worktree untouched`;
  const restored = restoreCheckpoint(ctx.paths.root, row.pre_task_ref, failed, row.branch);
  ctx.store.addNote({
    taskSet: ctx.taskSet,
    taskId: task.id,
    category: 'handoff',
    title: `Failed worktree checkpoint for ${task.id}`,
    content: `Task ended ${row.status}; failed work saved to ${failed.ref}. ${restored ? 'Restored ' + row.pre_task_ref : 'Automatic restoration stopped. Inspect the checkout before continuing.'}`,
    scopePaths: [],
    tags: ['failed-worktree'],
    importance: 3,
  });
  if (!restored) return `Could not safely restore ${row.pre_task_ref} for ${task.id}; saved current work at ${failed.ref}`;
  addEvent(ctx, { taskId: task.id, type: 'status', level: 'warning', message: `Restored pre-task worktree; failed work saved to ${failed.ref}` });
  return undefined;
}

async function runTask(ctx: RunCtx, task: Task): Promise<TaskOutcome> {
  let row = ctx.store.getTask(task.id, ctx.taskSet)!;
  if (row.status === 'done' || row.status === 'accepted') return { kind: 'done' };
  if ((row.status === 'blocked' || row.status === 'failed') && !ctx.flags.retry) {
    return { kind: row.status === 'blocked' ? 'blocked' : 'failed', summary: row.summary ?? undefined };
  }

  const resumeReview = row.status === 'reviewing';
  const baseSha = row.base_sha ?? headSha(ctx.paths.root) ?? EMPTY_TREE_SHA;
  const wasHeld = row.status === 'blocked' || row.status === 'failed';
  const nowBranch = currentBranch(ctx.paths.root);
  const runBranch = ctx.store.getRun(ctx.runId)?.branch ?? undefined;
  const ownershipBranch = row.branch ?? runBranch;
  if (ownershipBranch && ownershipBranch !== nowBranch) {
    const summary = `branch ownership changed from ${ownershipBranch} to ${nowBranch}; refusing to continue task ${task.id}`;
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
    addEvent(ctx, { taskId: task.id, type: 'error', level: 'error', message: summary });
    return { kind: 'blocked', summary };
  }
  const expectedBranch = ownershipBranch ?? nowBranch;
  // Only interrupted reviews continue to own the previous attempt's candidate.
  const preTaskRef = resumeReview ? row.pre_task_ref : createCheckpoint(ctx.paths.root, task.id, 'pre', { captureIndex: true })?.ref;
  if (!preTaskRef) return { kind: 'halted', halt: { category: 'git', reason: 'Could not establish a safe recovery baseline', taskId: task.id } };
  if (resumeReview) {
    ctx.store.updateTask(task.id, ctx.taskSet, {
      base_sha: baseSha,
      branch: expectedBranch,
      pre_task_ref: preTaskRef,
    });
    row = ctx.store.getTask(task.id, ctx.taskSet)!;
    addEvent(ctx, { taskId: task.id, type: 'status', message: `task ${task.id} resuming interrupted Advisor review` });
  } else {
    ctx.store.updateTask(task.id, ctx.taskSet, {
      status: 'running',
      base_sha: baseSha,
      branch: expectedBranch,
      pre_task_ref: preTaskRef,
      checkpoint_ref: null,
      approved_tree_sha: null,
      ...(wasHeld && ctx.flags.retry ? { attempts: 0 } : {}),
    });
    row = ctx.store.getTask(task.id, ctx.taskSet)!;
    addEvent(ctx, { taskId: task.id, type: 'status', message: `task ${task.id} started (${task.title})` });
  }

  const body = taskBody(ctx, task);
  const runner = makeRunner(ctx);

  // Advisor pre-execution review (skipped when resuming an already-approved post-review).
  if (!resumeReview && ctx.config.advisor.enabled && ctx.config.advisor.preReview && ctx.config.advisor.granularity === 'task' && !row.implementation_plan) {
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'advising' });
    const contextPack = buildContextPack({
      store: ctx.store,
      taskSet: ctx.taskSet,
      taskId: task.id,
      taskTitle: task.title,
      budgetChars: ctx.config.context.memoryBudgetChars,
      maxNotes: ctx.config.context.maxNotesPerSession,
      goal: ctx.goal,
      ...(ctx.config.context.repoMap ? { repoMap: buildRepoMap(ctx.paths.root) } : {}),
    });
    const pre: PreReviewResult = await runAdvisorPreReview({
      config: ctx.config,
      runSession: runner,
      taskId: task.id,
      taskSpec: body || `${task.id} — ${task.title}`,
      contextPack,
      goal: ctx.goal,
    });
    if (pre.history.some((h) => !h.ok)) {
      return { kind: 'halted', halt: { category: 'advisor_unavailable', reason: pre.advisorFeedback || 'Advisor pre-review session unavailable', taskId: task.id } };
    }
    if (!pre.approved) {
      if (ctx.config.advisor.onPreExhausted === 'block') {
        ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: `Advisor pre-review exhausted after ${pre.rounds} round(s): ${squash(pre.advisorFeedback, 300)}` });
        addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: advisor pre-review exhausted (onPreExhausted=block)` });
        return { kind: 'blocked', summary: 'advisor pre-review exhausted' };
      }
      ctx.store.addDecision({
        taskSet: ctx.taskSet,
        taskId: task.id,
        kind: 'advisor_verdict',
        summary: `Pre-review exhausted after ${pre.rounds} round(s); proceeding with advisor notes`,
        rationale: pre.advisorFeedback || 'configured onPreExhausted=proceed_with_advisor_notes',
        affectedTasks: [task.id],
      });
      ctx.store.updateTask(task.id, ctx.taskSet, { implementation_plan: pre.plan || pre.advisorFeedback || null, status: 'running' });
    } else {
      ctx.store.updateTask(task.id, ctx.taskSet, { implementation_plan: pre.plan || null, status: 'running' });
      ctx.store.addDecision({
        taskSet: ctx.taskSet,
        taskId: task.id,
        kind: 'advisor_verdict',
        summary: `Pre-review APPROVED (${pre.rounds} round${pre.rounds === 1 ? '' : 's'})`,
        rationale: pre.plan ? squash(pre.plan, 500) : 'plan approved by advisor',
        affectedTasks: [task.id],
      });
      addEvent(ctx, { taskId: task.id, type: 'advisor', message: `Advisor pre-review APPROVED (${pre.rounds} round${pre.rounds === 1 ? '' : 's'})` });
    }
    await slackNotify(ctx, 'advisorReview', `Advisor pre-review ${pre.approved ? 'APPROVED' : 'EXHAUSTED'}: ${task.id}`, [pre.advisorFeedback || pre.plan], task.id);
  }

  row = ctx.store.getTask(task.id, ctx.taskSet)!;
  let sessionCount = 0;
  let subtasksCreated = 0;
  let readyForReview = false;
  let lastVerifiedOk = false;
  let lastFingerprint: string | null = row.last_fingerprint;
  let stallRepeats = row.stall_repeats;
  let lastGateSummary = '';
  const taskStartedAt = Date.now();
  let flexWaitMs = 0;
  let flexEpisodeWaitMs = 0;
  let variantOverride: string | undefined;
  let resumingReview = resumeReview;

  for (;;) {
  readyForReview = false;
  if (resumingReview) {
    readyForReview = true;
    resumingReview = false;
  }
  while (!readyForReview && sessionCount < ctx.config.ralph.maxSessionsPerTask) {
    if (ctx.config.limits.maxMinutesPerTask > 0) {
      const elapsedMs = Date.now() - taskStartedAt - flexWaitMs;
      if (elapsedMs > ctx.config.limits.maxMinutesPerTask * 60_000) {
        ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: `maxMinutesPerTask (${ctx.config.limits.maxMinutesPerTask}) exceeded` });
        addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: maxMinutesPerTask exceeded (flex wait excluded)` });
        return { kind: 'blocked', summary: 'maxMinutesPerTask exceeded' };
      }
    }
    if (ctx.control.forceStopRequested) return { kind: 'paused' };
    if (ctx.control.pauseRequested || ctx.control.stopRequested) return { kind: 'paused' };
    if (ctx.control.wrapUpRequested) {
      ctx.control.wrapUpRequested = false;
      return { kind: 'paused', summary: 'wrap-up requested' };
    }
    if (ctx.config.limits.maxCostUsdPerRun > 0) {
      const run = ctx.store.getRun(ctx.runId);
      if (run && run.total_cost_usd >= ctx.config.limits.maxCostUsdPerRun) {
        return { kind: 'halted', halt: { category: 'budget', reason: `run cost $${run.total_cost_usd.toFixed(4)} reached maxCostUsdPerRun (${ctx.config.limits.maxCostUsdPerRun})`, taskId: task.id } };
      }
    }
    if (ctx.config.limits.maxCostUsdPerTask > 0) {
      const sessions = ctx.store.listSessions({ taskSet: ctx.taskSet, taskId: task.id });
      const cost = sessions.reduce((sum, s) => sum + Number(s.cost_usd ?? 0), 0);
      if (cost >= ctx.config.limits.maxCostUsdPerTask) {
        ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: `per-task cost ceiling reached ($${cost.toFixed(4)})` });
        return { kind: 'blocked', summary: 'maxCostUsdPerTask reached' };
      }
    }

    // Pick the next dependency-ready work item: first ready subtask, otherwise the task itself.
    const freshTaskRow = ctx.store.getTask(task.id, ctx.taskSet)!;
    if (freshTaskRow.status === 'reviewing') { readyForReview = true; break; }
    let selection = selectReadySubtasks(ctx, task.id);
    if (!selection.pending.length && ['done', 'accepted'].includes(freshTaskRow.status)) { readyForReview = true; break; }

    const contextPack = buildContextPack({
      store: ctx.store,
      taskSet: ctx.taskSet,
      taskId: task.id,
      taskTitle: task.title,
      scopePaths: [],
      budgetChars: ctx.config.context.memoryBudgetChars,
      maxNotes: ctx.config.context.maxNotesPerSession,
      goal: ctx.goal,
      ...(ctx.config.context.repoMap ? { repoMap: buildRepoMap(ctx.paths.root) } : {}),
    });

    const managerRole = ctx.config.ralph.managerRole;
    let boundary: BoundaryResponse = { subtasks: [], notes: [], sliceComplete: false, raw: '' };
    if (ctx.config.ralph.enabled) {
      const parentPlan = freshTaskRow.implementation_plan ?? undefined;
      const subtaskPlans = selection.pending
        .filter((s) => s.implementation_plan)
        .map((s) => ({ id: s.id, plan: s.implementation_plan! }));
      const startPrompt = buildStartBoundaryPrompt({
        taskId: task.id,
        taskTitle: task.title,
        taskSpec: body || `${task.id} — ${task.title}`,
        contextPack,
        goal: ctx.goal,
        remainingSlices: ctx.config.ralph.maxSessionsPerTask - sessionCount,
        allowedRoles: ['workhorse', 'art', 'escalation'],
        pendingSubtasks: selection.pending.map((s) => s.id),
        ...(parentPlan ? { approvedPlan: parentPlan } : {}),
        ...(subtaskPlans.length ? { subtaskPlans } : {}),
        readOnlyEvidenceMode: evidenceMode(ctx.config, managerRole),
      });
      const boundaryRes = await runner({ kind: 'ralph_start', role: managerRole, prompt: startPrompt, taskId: task.id, timeoutMin: ctx.config.advisor.timeoutMin });
      if (!boundaryRes.ok) {
        return { kind: 'halted', halt: { category: 'ralph_unavailable', reason: `Ralph start boundary unavailable: ${boundaryRes.error ?? 'session failed'}`, taskId: task.id } };
      }
      boundary = parseBoundaryResponse(boundaryRes.text, { parentTaskId: task.id });
      if (boundary.recommendedRole && !row.human_override_json) {
        ctx.store.updateTask(task.id, ctx.taskSet, { assigned_role: boundary.recommendedRole });
      }
      if (boundary.subtasks.length && ctx.config.ralph.allowSubtasks) {
        const created = createBoundarySubtasks(ctx, task.id, boundary.subtasks);
        subtasksCreated += created.length;
        if (created.length) addEvent(ctx, { taskId: task.id, type: 'status', message: `Ralph start boundary created subtasks: ${created.join(', ')}` });
      }
      selection = selectReadySubtasks(ctx, task.id);
      if (boundary.sliceComplete && !selection.pending.length && sessionCount > 0 && lastVerifiedOk) {
        ctx.store.updateTask(task.id, ctx.taskSet, { status: 'reviewing' });
        readyForReview = true;
        break;
      }
    } else {
      selection = { pending: [], ready: [], waiting: [] };
    }

    if (selection.pending.length && !selection.ready.length) {
      const detail = selection.waiting.map((w) => `${w.id} waits on ${w.unmet.join(', ')}`).join('; ');
      const summary = `subtask dependency deadlock: ${detail}`;
      ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
      addEvent(ctx, { taskId: task.id, type: 'error', level: 'error', message: `task ${task.id} blocked: ${summary}` });
      return { kind: 'blocked', summary };
    }

    const item: TaskRow = selection.ready[0] ?? ctx.store.getTask(task.id, ctx.taskSet)!;
    const itemTask: Task = item.id === task.id
      ? task
      : {
          ...task,
          id: item.id,
          title: item.title,
          num: Number(item.id.match(/^T(\d+)/)?.[1] ?? task.num),
          suffix: item.id.includes('.') ? item.id.split('.').slice(1).join('') : (item.id.match(/^T\d+([a-z]\d*)$/i)?.[1] ?? task.suffix),
          meta: {},
        };

    const parentPlan = freshTaskRow.implementation_plan ?? undefined;
    // Advisor subtask pre-review when configured at subtask granularity.
    if (ctx.config.advisor.enabled && ctx.config.advisor.preReview && ctx.config.advisor.granularity === 'subtask' && item.id !== task.id && !item.implementation_plan) {
      const pre = await runAdvisorPreReview({
        config: ctx.config,
        runSession: runner,
        taskId: item.id,
        taskSpec: `${item.title}\n\nParent task:\n${body}${parentPlan ? `\n\nApproved parent implementation plan:\n${parentPlan}` : ''}`,
        contextPack,
        goal: ctx.goal,
      });
      if (pre.history.some((h) => !h.ok)) {
        return { kind: 'halted', halt: { category: 'advisor_unavailable', reason: pre.advisorFeedback || 'Advisor subtask pre-review unavailable', taskId: item.id } };
      }
      if (!pre.approved && ctx.config.advisor.onPreExhausted === 'block') {
        ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary: 'Advisor subtask pre-review exhausted' });
        return { kind: 'blocked', summary: 'advisor subtask pre-review exhausted' };
      }
      if (pre.approved) {
        ctx.store.updateTask(item.id, ctx.taskSet, { implementation_plan: pre.plan || null });
      } else {
        ctx.store.updateTask(item.id, ctx.taskSet, { implementation_plan: pre.plan || pre.advisorFeedback || null });
        ctx.store.addDecision({
          taskSet: ctx.taskSet,
          taskId: item.id,
          kind: 'advisor_verdict',
          summary: `Subtask pre-review exhausted after ${pre.rounds} round(s); proceeding with advisor notes`,
          rationale: pre.advisorFeedback || 'configured onPreExhausted=proceed_with_advisor_notes',
          affectedTasks: [item.id],
        });
      }
    }

    ctx.store.updateTask(item.id, ctx.taskSet, { status: 'running' });
    const steering = ctx.store.pendingSteering(ctx.taskSet, task.id);
    const steeringText = steering.map((s) => `${s.author ? `${s.author}: ` : ''}${s.note}`).join('\n');
    const itemPlan = item.id === task.id ? undefined : (ctx.store.getTask(item.id, ctx.taskSet)?.implementation_plan ?? undefined);
    const executionPrompt = buildExecutionPrompt({
      taskId: task.id,
      taskTitle: task.title,
      taskSpec: body || `${task.id} — ${task.title}`,
      contextPack,
      brief: boundary.brief ?? boundary.slice ?? '',
      role: item.assigned_role ?? boundary.recommendedRole ?? 'workhorse',
      goal: ctx.goal,
      steering: steeringText,
      subtask: item.id === task.id ? undefined : `${item.id} — ${item.title}`,
      ...(parentPlan ? { approvedPlan: parentPlan } : {}),
      ...(itemPlan ? { subtaskPlan: itemPlan } : {}),
    });
    consumeSteeringForPack(ctx.store, ctx.taskSet, task.id);
    let exec = await runExecutionWithTimeoutCheck(
      ctx,
      task,
      row,
      item,
      (item.assigned_role ?? boundary.recommendedRole) as ModelRoleName | undefined,
      executionPrompt,
      { variantOverride },
    );
    sessionCount += 1;
    if (ctx.control.forceStopRequested) return { kind: 'paused' };
    addEvent(ctx, { taskId: item.id, sessionId: exec.sessionId, type: 'status', message: `execution session ${exec.sessionId} finished: ${exec.reportedStatus}${exec.costUsd !== undefined ? ` ($${exec.costUsd.toFixed(4)})` : ''}` });

    // Nudge once when a clean session omits the required SYMPHONY_RESULT block.
    if (!exec.blockedReason && exec.outcome.result.ok && !parseResultBlock(exec.text) && ctx.config.execution.nudgeOnMissingResult) {
      addEvent(ctx, { taskId: item.id, sessionId: exec.sessionId, type: 'warning', level: 'warning', message: `session ${exec.sessionId} ended without SYMPHONY_RESULT; sending one nudge session` });
      const nudgePrompt = `${executionPrompt}\n\n## Nudge: missing result block\nYour previous turn ended cleanly but without the required SYMPHONY_RESULT block. Close out now: finish only cheap remaining work, summarize what landed, and end with:\nSYMPHONY_RESULT\nstatus: <done|continue|blocked|failed>\nsummary: <one line>\nEND_SYMPHONY_RESULT`;
      const nudged = await runExecutionWithTimeoutCheck(
        ctx,
        task,
        row,
        item,
        (item.assigned_role ?? boundary.recommendedRole) as ModelRoleName | undefined,
        nudgePrompt,
        { kind: 'nudge', variantOverride, timeoutMin: ctx.config.limits.nudgeTimeoutMin },
      );
      sessionCount += 1;
      exec = nudged;
      addEvent(ctx, { taskId: item.id, sessionId: exec.sessionId, type: 'status', message: `nudge session ${exec.sessionId} finished: ${exec.reportedStatus}` });
    }

    if (exec.blockedReason) {
      if (item.id !== task.id) ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: exec.blockedReason });
      ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary: exec.blockedReason });
      addEvent(ctx, { taskId: item.id, type: 'blocked', level: 'error', message: `task ${item.id} blocked: ${exec.blockedReason}` });
      return { kind: 'blocked', summary: exec.blockedReason };
    }

    // Handle provider/fatal failures before verify.
    let effectiveStatus = exec.reportedStatus;
    let verifySummary = '';
    let gateSummary = '';
    let verified: Awaited<ReturnType<typeof verifyAndGate>> | undefined;
    lastVerifiedOk = false;
    if (exec.outcome.result.ok || effectiveStatus === 'continue' || effectiveStatus === 'blocked') {
      flexEpisodeWaitMs = 0;
      if (exec.outcome.result.ok) ctx.store.updateTask(item.id, ctx.taskSet, { transient_retries: 0 });
      // Deterministic verify + acceptance gates. No path may complete a task without passing these.
      ctx.store.updateTask(item.id, ctx.taskSet, { status: 'verifying' });
      verified = await verifyAndGate(ctx, task, item, exec.sessionId, baseSha, variantOverride);
      lastVerifiedOk = verified.ok;
      if (effectiveStatus === 'continue') {
        if (verified.ok) ctx.store.updateTask(item.id, ctx.taskSet, { status: 'running' });
        else effectiveStatus = verified.blocked ? 'blocked' : 'failed';
      }
      verifySummary = verified.verifySummary;
      gateSummary = verified.gateSummary;
      lastGateSummary = gateSummary || lastGateSummary;
      if (effectiveStatus === 'done' && !verified.ok) {
        effectiveStatus = verified.blocked ? 'blocked' : 'failed';
      }
      if (verified.blocked) effectiveStatus = 'blocked';
      if (!verified.ok && verified.reason) verifySummary = `${verifySummary}${verifySummary ? '; ' : ''}${verified.reason}`;
    } else {
      const classified = classifyFailure(outcomeEvidence(exec.outcome), ctx.config.halt.onCategories);
      if (fatalCategory(ctx.config, classified.category)) {
        return { kind: 'halted', halt: { category: classified.category, reason: classified.message, taskId: item.id } };
      }
      const spec = resolveSession(ctx.config, {
        role: (item.assigned_role ?? boundary.recommendedRole) as ModelRoleName | undefined,
        task,
        cli: ctx.cli,
        env: ctx.env,
        assignedRole: item.assigned_role ?? undefined,
      }).spec;
      const flex = isFlexVariant(ctx.config, spec.variant)
        ? resolveFlexDecision(ctx.config, spec.variant, classified.category, classified.message)
        : { action: 'fail' as const };
      let retryLoop = false;
      if (flex.action === 'block') {
        ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary: `flex capacity unavailable: ${classified.message}` });
        addEvent(ctx, { taskId: item.id, type: 'flex_wait', level: 'error', message: `flex capacity unavailable; blocking: ${classified.message}` });
        return { kind: 'blocked', summary: 'flex capacity unavailable' };
      }
      if (flex.action === 'standard') {
        const nextVariant = applyStandardVariant(ctx.config, spec.variant, flex.standardVariant);
        variantOverride = nextVariant;
        flexEpisodeWaitMs = 0;
        addEvent(ctx, { taskId: item.id, type: 'flex_wait', message: `flex capacity unavailable; explicit opt-in: switching variant ${spec.variant ?? '(default)'} -> ${nextVariant ?? '(default)'}` });
        retryLoop = true;
      } else if (flex.action === 'wait') {
        const budgetMs = ctx.config.flex.maxWaitMin > 0 ? ctx.config.flex.maxWaitMin * 60_000 : 0;
        const pollMs = Math.max(10, (classified.retryAfterSec ?? ctx.config.flex.pollIntervalSec) * 1000);
        const applyExceeded = (): 'retry' | 'block' | 'fail' => {
          if (ctx.config.flex.onMaxWaitExceeded === 'block') return 'block';
          if (ctx.config.flex.onMaxWaitExceeded === 'standard') {
            variantOverride = applyStandardVariant(ctx.config, spec.variant, flex.standardVariant);
            addEvent(ctx, { taskId: item.id, type: 'flex_wait', message: `flex maxWaitMin exceeded; explicit opt-in: switching variant ${spec.variant ?? '(default)'} -> ${variantOverride ?? '(default)'}` });
            return 'retry';
          }
          return 'fail';
        };
        if (budgetMs > 0 && flexEpisodeWaitMs >= budgetMs) {
          const exceeded = applyExceeded();
          if (exceeded === 'block') {
            ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary: 'flex capacity wait exceeded maxWaitMin' });
            return { kind: 'blocked', summary: 'flex capacity wait exceeded maxWaitMin' };
          }
          if (exceeded === 'retry') retryLoop = true;
        } else {
          const remaining = budgetMs > 0 ? Math.max(0, budgetMs - flexEpisodeWaitMs) : pollMs;
          const waitMs = Math.max(10, budgetMs > 0 ? Math.min(pollMs, remaining || pollMs) : pollMs);
          addEvent(ctx, { taskId: item.id, type: 'flex_wait', message: `flex capacity unavailable; waiting ${waitMs}ms (poll ${ctx.config.flex.pollIntervalSec}s, maxWaitMin=${ctx.config.flex.maxWaitMin})` });
          const waitStart = Date.now();
          await sleep(waitMs, ctx.signal);
          const actual = Date.now() - waitStart;
          flexWaitMs += actual;
          flexEpisodeWaitMs += actual;
          if (budgetMs > 0 && flexEpisodeWaitMs >= budgetMs) {
            const exceeded = applyExceeded();
            if (exceeded === 'block') {
              ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary: 'flex capacity wait exceeded maxWaitMin' });
              return { kind: 'blocked', summary: 'flex capacity wait exceeded maxWaitMin' };
            }
            if (exceeded === 'retry') retryLoop = true;
          } else {
            retryLoop = true;
          }
        }
      }
      if (retryLoop) {
        sessionCount = Math.max(0, sessionCount - 1);
        continue;
      }

      // Ordinary transient infrastructure failures: exponential retry without burning task attempts.
      if (classified.transient) {
        const tr = ctx.store.getTask(item.id, ctx.taskSet)?.transient_retries ?? 0;
        if (tr < ctx.config.retry.maxAttempts) {
          ctx.store.updateTask(item.id, ctx.taskSet, { transient_retries: tr + 1 });
          const delay = retryDelayMs(ctx.config.retry, tr + 1, classified.retryAfterSec);
          addEvent(ctx, { taskId: item.id, type: 'warning', level: 'warning', message: `transient ${classified.category} failure; retry ${tr + 1}/${ctx.config.retry.maxAttempts} in ${Math.round(delay / 1000)}s: ${squash(classified.message, 180)}` });
          if (delay > 0) await sleep(delay, ctx.signal);
          sessionCount = Math.max(0, sessionCount - 1);
          continue;
        }
      }
      effectiveStatus = 'failed';
    }

    // Fingerprint + stall detection.
    const fp = progressFingerprint(ctx.paths.root, lastVerifiedOk, ctx.exclude);
    const stall = evaluateStall(lastFingerprint, stallRepeats, fp, ctx.config.ralph.stallDetection.maxRepeats);
    lastFingerprint = fp;
    stallRepeats = stall.repeats;
    ctx.store.updateTask(item.id, ctx.taskSet, { last_fingerprint: fp, stall_repeats: stallRepeats });
    if (ctx.config.ralph.stallDetection.enabled && stall.stalled) {
      ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary: `stall detected: identical progress fingerprint repeated ${stall.repeats} time(s)` });
      addEvent(ctx, { taskId: item.id, type: 'blocked', level: 'error', message: `task ${item.id} blocked: deterministic anti-thrash stall detection triggered` });
      return { kind: 'blocked', summary: 'stall detected' };
    }

    // Finish boundary (read-only manager) after every execution session (skipped when ralph disabled).
    let finished: BoundaryResponse = { subtasks: [], notes: [], sliceComplete: false, raw: '' };
    if (ctx.config.ralph.enabled) {
      const diff = git(ctx.paths.root, ['diff', '--stat']).stdout;
      const pendingAfter = pendingSubtasks(ctx, task.id).map((t) => t.id);
      const finishPrompt = buildFinishBoundaryPrompt({
        taskId: task.id,
        taskTitle: task.title,
        taskSpec: body || `${task.id} — ${task.title}`,
        goal: ctx.goal,
        contextPack,
        diff,
        summary: exec.summary,
        verifyResult: verifySummary,
        gateEvidence: gateSummary,
        pendingTasks: pendingAfter,
        ...(parentPlan ? { approvedPlan: parentPlan } : {}),
        readOnlyEvidenceMode: evidenceMode(ctx.config, managerRole),
      });
      const finishRes = await runner({ kind: 'ralph_end', role: managerRole, prompt: finishPrompt, taskId: task.id, timeoutMin: ctx.config.advisor.timeoutMin });
      if (!finishRes.ok) {
        return { kind: 'halted', halt: { category: 'ralph_unavailable', reason: `Ralph finish boundary unavailable: ${finishRes.error ?? 'session failed'}`, taskId: task.id } };
      }
      finished = parseBoundaryResponse(finishRes.text, { parentTaskId: task.id });
    }
    for (const note of finished.notes) {
      ctx.store.addNote({
        taskSet: ctx.taskSet,
        taskId: item.id,
        sessionId: exec.sessionId,
        category: note.category,
        title: note.title,
        content: note.content,
        scopePaths: note.scopePaths ?? [],
        tags: note.tags ?? [],
        importance: note.importance ?? 2,
      });
    }
    if (finished.pivot) {
      if (!ctx.config.ralph.allowPivot) {
        addEvent(ctx, { taskId: item.id, type: 'pivot', level: 'warning', message: 'Ralph pivot rejected: allowPivot=false' });
      } else {
        const validation = validatePivotProposal(ctx.store, ctx.taskSet, finished.pivot, {
          parentTaskId: task.id,
          maxSubtaskDepth: ctx.config.limits.maxSubtaskDepth,
          maxSubtasksPerTask: ctx.config.ralph.maxSubtasksPerTask,
        });
        if (!validation.ok) {
          addEvent(ctx, { taskId: item.id, type: 'pivot', level: 'warning', message: `Ralph pivot rejected safely: ${validation.reason ?? validation.issues.join('; ')}` });
        } else {
          let approvedPivot = true;
          if (ctx.config.advisor.enabled && ctx.config.ralph.consultAdvisorOnPivot) {
            const pivotPrompt = [
              'You are the Advisor validating a proposed Ralph pivot (read-only).',
              `Holistic goal:\n${ctx.goal}`,
              `Task specification:\n${body}`,
              `Pivot proposal:\n${JSON.stringify(finished.pivot)}`,
              'Only pending tasks may be changed and the DAG must remain acyclic. End with VERDICT: APPROVED or VERDICT: NEEDS_CHANGES.',
            ].join('\n\n');
            const adv = await runner({ kind: 'advisor_post', role: ctx.config.advisor.advisorRole, prompt: pivotPrompt, taskId: task.id, timeoutMin: ctx.config.advisor.timeoutMin });
            if (!adv.ok) return { kind: 'halted', halt: { category: 'advisor_unavailable', reason: `Advisor pivot validation unavailable: ${adv.error ?? 'session failed'}`, taskId: task.id } };
            approvedPivot = /VERDICT:\s*APPROVED\b/i.test(adv.text);
          }
          if (approvedPivot) {
            const applied = applyPivotProposal(ctx.store, ctx.taskSet, finished.pivot, {
              parentTaskId: task.id,
              maxSubtaskDepth: ctx.config.limits.maxSubtaskDepth,
              maxSubtasksPerTask: ctx.config.ralph.maxSubtasksPerTask,
            });
            if (applied.ok) {
              subtasksCreated += applied.applied?.subtasks.length ?? 0;
              addEvent(ctx, { taskId: item.id, type: 'pivot', message: `Ralph pivot applied${applied.applied?.subtasks.length ? `: created ${applied.applied.subtasks.join(', ')}` : ''}` });
              await slackNotify(ctx, 'ralphPivot', `Ralph pivot applied on ${task.id}`, [finished.pivot.summary ?? 'pending-task pivot'], task.id);
            } else {
              addEvent(ctx, { taskId: item.id, type: 'pivot', level: 'warning', message: `Ralph pivot rejected safely: ${applied.reason ?? 'validation failed'}` });
            }
          } else {
            addEvent(ctx, { taskId: item.id, type: 'pivot', level: 'warning', message: 'Ralph pivot rejected by Advisor' });
          }
        }
      }
    }

    // Checkpoint this slice: branch commits are only allowed for green (verified) slices.
    const itemDone = effectiveStatus === 'done';
    const greenSlice = verified?.ok === true && (effectiveStatus === 'done' || effectiveStatus === 'continue');
    if (greenSlice) {
      const cp = checkpointSlice(ctx, task, item, sessionCount, itemDone, expectedBranch);
      if (cp.commit?.status === 'committed') {
        // A committed green slice is the baseline for the next slice.
        const baseline = createCheckpoint(ctx.paths.root, task.id, 'pre', { captureIndex: true });
        if (!baseline) return { kind: 'halted', halt: { category: 'git', reason: 'Could not checkpoint committed slice', taskId: item.id } };
        ctx.store.updateTask(task.id, ctx.taskSet, { pre_task_ref: baseline.ref });
      }
      if (cp.commit?.status === 'failed') {
        return { kind: 'halted', halt: { category: 'git', reason: `slice commit failed: ${cp.commit.detail}`, taskId: item.id } };
      }
    }

    if (effectiveStatus === 'done') {
      if (item.id !== task.id) {
        ctx.store.updateTask(item.id, ctx.taskSet, { status: 'done', summary: exec.summary });
        const remaining = pendingSubtasks(ctx, task.id).filter((t) => !['done', 'accepted'].includes(t.status));
        if (remaining.length) continue;
        ctx.store.updateTask(task.id, ctx.taskSet, { status: 'reviewing', summary: exec.summary });
        readyForReview = true;
        break;
      }
      ctx.store.updateTask(task.id, ctx.taskSet, { status: 'reviewing', summary: exec.summary });
      readyForReview = true;
      break;
    }
    if (effectiveStatus === 'continue') {
      if (finished.sliceComplete && item.id === task.id && lastVerifiedOk) {
        ctx.store.updateTask(task.id, ctx.taskSet, { status: 'reviewing', summary: exec.summary });
        readyForReview = true;
        break;
      }
      continue;
    }
    if (effectiveStatus === 'blocked') {
      const summary = verified?.reason ?? exec.summary ?? verifySummary ?? 'blocked';
      ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary });
      if (item.id !== task.id) ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
      addEvent(ctx, { taskId: item.id, type: 'blocked', level: 'error', message: `task ${item.id} reported blocked: ${squash(summary, 300)}` });
      return { kind: 'blocked', summary };
    }
    // failed -> count attempt and retry within maxAttemptsPerTask / maxSessionsPerTask.
    const attempts = (ctx.store.getTask(item.id, ctx.taskSet)?.attempts ?? 0) + 1;
    ctx.store.updateTask(item.id, ctx.taskSet, { attempts, summary: exec.summary || verifySummary || 'failed' });
    if (attempts >= ctx.config.halt.maxAttemptsPerTask) {
      const summary = verified?.reason ?? exec.summary ?? verifySummary ?? 'failed';
      ctx.store.updateTask(item.id, ctx.taskSet, { status: 'failed', summary });
      if (item.id !== task.id) ctx.store.updateTask(task.id, ctx.taskSet, { status: 'failed', summary });
      addEvent(ctx, { taskId: item.id, type: 'error', level: 'error', message: `task ${item.id} failed after ${attempts} attempt(s): ${squash(summary, 300)}` });
      return { kind: 'failed', summary };
    }
  }

  if (!readyForReview) {
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: `maxSessionsPerTask (${ctx.config.ralph.maxSessionsPerTask}) reached without completion` });
    addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: maxSessionsPerTask reached` });
    return { kind: 'blocked', summary: 'maxSessionsPerTask reached' };
  }

  // Branch ownership must still hold before review/finalization.
  if (currentBranch(ctx.paths.root) !== expectedBranch) {
    const summary = `branch ownership changed from ${expectedBranch} to ${currentBranch(ctx.paths.root)} before review/finalization`;
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
    addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
    return { kind: 'blocked', summary };
  }

  // Resumed reviews must re-establish deterministic verification before any approval/finalization.
  if (resumeReview || !lastVerifiedOk) {
    const current = ctx.store.getTask(task.id, ctx.taskSet)!;
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'verifying' });
    const verified = await verifyAndGate(ctx, task, current, undefined, baseSha, variantOverride);
    lastVerifiedOk = verified.ok;
    lastGateSummary = verified.gateSummary || lastGateSummary;
    if (!verified.ok) {
      const status = verified.blocked ? 'blocked' : 'failed';
      const summary = verified.reason ?? (verified.verifySummary || 'deterministic verification failed');
      ctx.store.updateTask(task.id, ctx.taskSet, { status, summary });
      addEvent(ctx, { taskId: task.id, type: status === 'blocked' ? 'blocked' : 'error', level: 'error', message: `task ${task.id} ${status}: ${squash(summary, 300)}` });
      return { kind: status, summary };
    }
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'reviewing' });
  }
  if (!lastVerifiedOk) {
    const summary = 'task reached review without passing deterministic verification';
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
    addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
    return { kind: 'blocked', summary };
  }

  // Advisor post-execution review + tree-bound approval.
  if (ctx.config.git.autoIgnoreUntracked) {
    const guard = guardGitignore(ctx.paths.root, { enabled: true, extra: ctx.config.git.extraIgnore });
    if (guard.added.length) ctx.log.warn(`auto-ignored ephemeral/secret files via .gitignore: ${guard.added.join(', ')}`);
  }
  if (ctx.config.git.checkpointMode === 'ref') {
    // Include ignore updates in the exact candidate even when post-review is disabled.
    const cp = createCheckpoint(ctx.paths.root, task.id, `review-${stamp()}`);
    if (!cp) return { kind: 'halted', halt: { category: 'git', reason: 'Could not checkpoint candidate', taskId: task.id } };
    ctx.store.updateTask(task.id, ctx.taskSet, { checkpoint_ref: cp.ref });
  }
  if (ctx.config.advisor.enabled && ctx.config.advisor.postReview) {
    const current = ctx.store.getTask(task.id, ctx.taskSet)!;
    const candidate = candidateTreeForReview(ctx.paths, ctx.config, task.id, current);
    if (!candidate) {
      return { kind: 'halted', halt: { category: 'git', reason: 'could not compute candidate tree for advisor post-review', taskId: task.id } };
    }
    const diff = diffForReview(ctx.paths.root, baseSha, candidate.tree);
    const gates = ctx.store.listGateResults(task.id, ctx.taskSet).map((r) => `${r.criterion_id}/${r.gate_kind}:${r.status}`).join(', ');
    const post: PostReviewResult = await runAdvisorPostReview({
      config: ctx.config,
      runSession: runner,
      taskId: task.id,
      taskSpec: body || `${task.id} — ${task.title}`,
      plan: current.implementation_plan ?? '',
      diff: diff.slice(0, 60_000),
      candidateTree: candidate.tree,
      baseSha,
      gateEvidence: gates || lastGateSummary,
    });
    if (!post.ok) {
      // Leave the task in the nonterminal `reviewing` state so restart resumes this review.
      ctx.store.updateTask(task.id, ctx.taskSet, { status: 'reviewing' });
      return { kind: 'halted', halt: { category: 'advisor_unavailable', reason: `Advisor post-review unavailable: ${post.error ?? 'session failed'}`, taskId: task.id } };
    }
    addEvent(ctx, { taskId: task.id, type: 'advisor', message: `Advisor post-review ${post.verdict ?? 'NO_VERDICT'}: ${squash(post.feedback, 240)}` });
    await slackNotify(ctx, 'advisorReview', `Advisor post-review ${post.verdict ?? 'NO_VERDICT'}: ${task.id}`, [post.feedback], task.id);
    if (post.verdict === 'APPROVED') {
      ctx.store.updateTask(task.id, ctx.taskSet, { approved_tree_sha: candidate.tree });
      ctx.store.addDecision({
        taskSet: ctx.taskSet,
        taskId: task.id,
        kind: 'advisor_verdict',
        summary: `Post-review APPROVED at tree ${candidate.tree.slice(0, 12)}`,
        rationale: squash(post.feedback, 500),
        affectedTasks: [task.id],
      });
      const verified = verifyApprovedTree(ctx.store, ctx.paths, ctx.config, task.id, ctx.taskSet);
      if (!verified.ok) {
        ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: 'Advisor approval invalidated: candidate tree drifted before final commit' });
        addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: approved tree drifted before final commit` });
        return { kind: 'blocked', summary: 'approved tree drifted' };
      }
      break;
    } else if (post.verdict === 'NEEDS_CHANGES' || post.verdict === 'PIVOT_NEEDED') {
      const rejections = (ctx.store.getTask(task.id, ctx.taskSet)?.post_rejections ?? 0) + 1;
      ctx.store.updateTask(task.id, ctx.taskSet, { post_rejections: rejections });
      if (post.verdict === 'PIVOT_NEEDED') {
        ctx.store.addDecision({
          taskSet: ctx.taskSet,
          taskId: task.id,
          kind: 'pivot',
          summary: `Advisor post-review requested PIVOT_NEEDED`,
          rationale: squash(post.feedback, 500),
          affectedTasks: [task.id],
        });
      }
      if (rejections <= ctx.config.advisor.maxPostRejections && subtasksCreated < ctx.config.ralph.maxSubtasksPerTask) {
        const rem = createBoundarySubtasks(ctx, task.id, [{ title: `Remediation (post-review ${rejections}): ${squash(post.feedback, 100)}`, role: 'escalation' }]);
        if (rem.length) {
          subtasksCreated += rem.length;
          const remediationPlan = `Advisor post-review ${post.verdict} (rejection ${rejections}) remediation feedback:\n${post.feedback}`;
          for (const id of rem) {
            ctx.store.updateTask(id, ctx.taskSet, { implementation_plan: remediationPlan });
            ctx.store.addNote({
              taskSet: ctx.taskSet,
              taskId: id,
              category: 'remediation',
              title: `Advisor post-review remediation for ${task.id}`,
              content: post.feedback,
              scopePaths: [],
              tags: ['advisor', 'post-review'],
              importance: 3,
            });
          }
          ctx.store.updateTask(task.id, ctx.taskSet, { status: 'running' });
          lastVerifiedOk = false;
          addEvent(ctx, { taskId: task.id, type: 'status', message: `Advisor post-review NEEDS_CHANGES: queued remediation subtask ${rem.join(', ')}` });
          continue;
        }
      }
      ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: `Advisor post-review ${post.verdict}: ${squash(post.feedback, 300)}` });
      addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked after post-review rejections (${rejections})` });
      return { kind: 'blocked', summary: post.feedback };
    } else {
      ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: `Advisor post-review ${post.verdict ?? 'BLOCKED'}: ${squash(post.feedback, 300)}` });
      addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked by Advisor post-review` });
      return { kind: 'blocked', summary: post.feedback };
    }
  }
  break;
  }

  // Finalize the task by committing the exact reviewed candidate tree and marking DONE only after
  // the commit succeeds. Never re-stage or mutate .gitignore after approval.
  if (currentBranch(ctx.paths.root) !== expectedBranch) {
    const summary = `branch ownership changed from ${expectedBranch} to ${currentBranch(ctx.paths.root)} before final commit`;
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
    addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
    return { kind: 'blocked', summary };
  }
  if (!lastVerifiedOk) {
    const summary = 'deterministic verification did not pass before finalization';
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
    addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
    return { kind: 'blocked', summary };
  }
  const currentRow = ctx.store.getTask(task.id, ctx.taskSet)!;
  let targetTree = currentRow.approved_tree_sha ?? undefined;
  if (!targetTree) {
    const candidate = candidateTreeForReview(ctx.paths, ctx.config, task.id, currentRow);
    if (!candidate) {
      return { kind: 'halted', halt: { category: 'git', reason: 'could not compute candidate tree for finalization', taskId: task.id } };
    }
    targetTree = candidate.tree;
  }
  const worktreeTree = worktreeRevision(ctx.paths.root)?.tree;
  if (!worktreeTree || worktreeTree !== targetTree) {
    const summary = `candidate tree drifted before final commit (expected ${targetTree.slice(0, 12)}, worktree ${(worktreeTree ?? 'unknown').slice(0, 12)})`;
    ctx.store.updateTask(task.id, ctx.taskSet, { approved_tree_sha: null, status: 'blocked', summary });
    addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
    return { kind: 'blocked', summary };
  }
  if (ctx.config.git.checkpointMode === 'ref' && currentRow.checkpoint_ref) {
    const refTree = git(ctx.paths.root, ['rev-parse', '--verify', `${currentRow.checkpoint_ref}^{tree}`]);
    if (refTree.code !== 0 || refTree.stdout !== targetTree) {
      const summary = `checkpoint ref tree ${refTree.stdout.slice(0, 12) || '(missing)'} does not match reviewed tree ${targetTree.slice(0, 12)}`;
      ctx.store.updateTask(task.id, ctx.taskSet, { approved_tree_sha: null, status: 'blocked', summary });
      addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
      return { kind: 'blocked', summary };
    }
  }
  const finalStatus = 'done';
  const message = renderCommitMessage(ctx.config.git.commitMessageTemplate, task.id, task.title, finalStatus);
  let finalSha: string | undefined;
  const commit = commitExactTree(ctx.paths.root, targetTree, message, { expectedBranch });
  if (commit.status === 'failed') {
    return { kind: 'halted', halt: { category: 'git', reason: `final commit failed: ${commit.detail}`, taskId: task.id } };
  }
  if (commit.status === 'committed') finalSha = commit.sha;
  const headTree = git(ctx.paths.root, ['rev-parse', 'HEAD^{tree}']).stdout;
  if (headTree !== targetTree) {
    return { kind: 'halted', halt: { category: 'git', reason: `final HEAD tree ${headTree.slice(0, 12)} does not match reviewed tree ${targetTree.slice(0, 12)}`, taskId: task.id } };
  }
  ctx.store.updateTask(task.id, ctx.taskSet, {
    status: 'done',
    ...(finalSha ? { final_commit_sha: finalSha } : {}),
    summary: 'done',
  });
  try { patchRoadmapFile(ctx.paths.roadmap, task.id, 'done'); } catch { /* best effort */ }
  addEvent(ctx, { taskId: task.id, type: 'status', message: `task ${task.id} done${finalSha ? ` (${finalSha})` : ''}` });
  return { kind: 'done' };
}

// ── Main loop ──────────────────────────────────────────────────────────────────

export async function runRalphLoop(opts: RalphRunOptions): Promise<RalphRunResult> {
  const flags = opts.flags ?? {};
  const ctx: RunCtx = {
    ...opts,
    control: opts.control ?? newRunControl(),
    flags,
    goal: '',
    tasks: [],
    taskBodies: new Map(),
    exclude: acceptanceExcludes(opts.paths),
  };
  const loaded = loadAndSyncTasks(ctx);
  ctx.tasks = loaded.tasks;
  ctx.taskBodies = loaded.bodies;
  ctx.goal = roadmapGoal(ctx);

  if (flags.dryRun) {
    const pending = ctx.store.listTasks(ctx.taskSet).filter((t) => !['done', 'accepted'].includes(t.status));
    opts.log.info(`dry-run: ${pending.length} pending task(s): ${pending.map((t) => t.id).join(', ')}`);
    return { exitCode: 0, status: 'done', processed: 0 };
  }

  let processed = 0;
  let consecutiveFailures = 0;
  let maxTasks = ctx.config.limits.maxTasksPerRun;
  if (flags.maxTasks !== undefined) maxTasks = flags.maxTasks;
  if (ctx.flags.maxIterations && ctx.flags.maxIterations > 0) {
    // --max-iterations caps sessions per task in v2.
    ctx.config = { ...ctx.config, ralph: { ...ctx.config.ralph, maxSessionsPerTask: ctx.flags.maxIterations } };
  }

  const onlySet = flags.only?.length ? new Set(flags.only) : undefined;
  const fromOrder = flags.from ? ctx.tasks.find((t) => t.id === flags.from)?.order : undefined;
  const toOrder = flags.to ? ctx.tasks.find((t) => t.id === flags.to)?.order : undefined;
  const eligibleIds = new Set(ctx.tasks.filter((t) => {
    if (onlySet && !onlySet.has(t.id)) return false;
    if (fromOrder !== undefined && t.order < fromOrder) return false;
    if (toOrder !== undefined && t.order > toOrder) return false;
    return true;
  }).map((t) => t.id));
  const handled = new Set<string>();
  let budgetCloseSent = false;

  // Recompute topological order each iteration so mid-run pivots (sort_order / task_dependencies) apply.
  for (;;) {
    const orderedTasks = currentTopoOrder(ctx);
    const candidates = orderedTasks.filter((t) => eligibleIds.has(t.id) && !handled.has(t.id));
    if (!candidates.length) break;
    let task: Task | undefined;
    const waiting: Array<{ task: Task; unmet: string[] }> = [];
    let skippedAny = false;
    for (const cand of candidates) {
      const row = ctx.store.getTask(cand.id, ctx.taskSet);
      if (!row) { handled.add(cand.id); skippedAny = true; continue; }
      if (row.status === 'done' || row.status === 'accepted') { handled.add(cand.id); skippedAny = true; continue; }
      if ((row.status === 'blocked' || row.status === 'failed') && !flags.retry) {
        handled.add(cand.id);
        skippedAny = true;
        addEvent(ctx, { taskId: cand.id, type: 'status', message: `skipping ${row.status} task ${cand.id} (use --retry to retry)` });
        if (ctx.config.execution.onBlocked === 'stop') return { exitCode: 2, status: 'error', processed, reason: `task ${cand.id} is ${row.status}` };
        continue;
      }
      // Dependency enforcement: all dependsOn must be done/accepted.
      const deps = ctx.store.getTaskDependencies(ctx.taskSet, cand.id);
      const unmet = deps.filter((d) => {
        const dep = ctx.store.getTask(d, ctx.taskSet);
        return !dep || !['done', 'accepted'].includes(dep.status);
      });
      if (unmet.length) {
        waiting.push({ task: cand, unmet });
        continue;
      }
      task = cand;
      break;
    }
    if (!task) {
      if (skippedAny) continue;
      if (waiting.length) {
        const detail = waiting.map((w) => `${w.task.id} waits on ${w.unmet.join(', ')}`).join('; ');
        const reason = `unresolved task dependency deadlock: ${detail}`;
        addEvent(ctx, { type: 'error', level: 'error', message: reason });
        return { exitCode: 2, status: 'error', processed, reason };
      }
      break;
    }
    if (ctx.control.forceStopRequested) return { exitCode: 0, status: 'stopped', processed };
    if (ctx.control.pauseRequested || ctx.control.stopRequested) return { exitCode: 0, status: 'paused', processed };
    if (ctx.control.pauseAtTask && ctx.control.pauseAtTask === task.id) {
      ctx.control.pauseAtTask = undefined;
      return { exitCode: 0, status: 'paused', processed };
    }
    if (maxTasks > 0 && processed >= maxTasks) return { exitCode: 0, status: 'paused', processed, reason: `maxTasksPerRun (${maxTasks}) reached` };
    if (ctx.config.limits.maxCostUsdPerRun > 0) {
      const run = ctx.store.getRun(ctx.runId);
      if (run && run.total_cost_usd >= ctx.config.limits.maxCostUsdPerRun) {
        await slackNotify(ctx, 'budgetExceeded', `Run budget exceeded ($${run.total_cost_usd.toFixed(4)})`, [`maxCostUsdPerRun=${ctx.config.limits.maxCostUsdPerRun}`]);
        return haltResult(ctx, { category: 'budget', reason: `run cost $${run.total_cost_usd.toFixed(4)} reached maxCostUsdPerRun (${ctx.config.limits.maxCostUsdPerRun})` }, 3, processed);
      }
    }

    ctx.store.updateRun(ctx.runId, { current_task_id: task.id });
    await slackNotify(ctx, 'taskStart', `Starting ${task.id} — ${task.title}`, [], task.id);
    const outcome = await runTask(ctx, task);
    handled.add(task.id);
    if (outcome.kind === 'halted') {
      return haltResult(ctx, outcome.halt!, 3, processed);
    }
    if (outcome.kind === 'paused') {
      return { exitCode: 0, status: 'paused', processed, ...(outcome.summary ? { reason: outcome.summary } : {}) };
    }
    processed += 1;
    const taskRow = ctx.store.getTask(task.id, ctx.taskSet);
    const statusLabel = outcome.kind === 'done' ? 'done' : outcome.kind === 'blocked' ? 'blocked' : 'failed';
    if (outcome.kind !== 'done' && (ctx.config.git.checkpointMode === 'ref' || ctx.config.execution.onBlocked === 'continue')) {
      const reason = isolateFailedWork(ctx, task);
      if (reason) return haltResult(ctx, { category: 'git', reason, taskId: task.id }, 3, processed);
    }
    fireLifecycleHook(ctx, 'afterTask', {
      SYMPHONY_TASK: task.id,
      SYMPHONY_TITLE: task.title,
      SYMPHONY_STATUS: statusLabel,
      SYMPHONY_COST: String(ctx.store.listSessions({ taskSet: ctx.taskSet, taskId: task.id }).reduce((a, s) => a + Number(s.cost_usd ?? 0), 0).toFixed(4)),
    });
    if (outcome.kind === 'done') {
      await slackNotify(ctx, 'taskDone', `${task.id} — ${task.title}`, [outcome.summary ?? taskRow?.summary ?? ''], task.id);
      consecutiveFailures = 0;
    } else if (outcome.kind === 'blocked' || outcome.kind === 'failed') {
      if (outcome.kind === 'blocked') {
        fireLifecycleHook(ctx, 'onBlocked', { SYMPHONY_TASK: task.id, SYMPHONY_STATUS: statusLabel, SYMPHONY_REASON: outcome.summary ?? '' });
      }
      await slackNotify(ctx, outcome.kind === 'blocked' ? 'taskBlocked' : 'taskFailed', `${task.id} — ${task.title} ${statusLabel}`, [outcome.summary ?? ''], task.id);
      consecutiveFailures += 1;
      if (ctx.config.execution.onBlocked === 'stop') {
        return { exitCode: 2, status: 'error', processed, reason: outcome.summary ?? `task ${task.id} ${outcome.kind}` };
      }
      if (consecutiveFailures >= ctx.config.halt.maxConsecutiveFailures) {
        return haltResult(ctx, { category: 'consecutive_failures', reason: `${consecutiveFailures} consecutive task failures; last: ${task.id} ${outcome.kind}`, taskId: task.id }, 3, processed);
      }
    }
    if (ctx.config.limits.maxCostUsdPerRun > 0 && !budgetCloseSent) {
      const run = ctx.store.getRun(ctx.runId);
      if (run && run.total_cost_usd >= ctx.config.limits.maxCostUsdPerRun * 0.8) {
        budgetCloseSent = true;
        await slackNotify(ctx, 'budgetClose', `Approaching run budget ($${run.total_cost_usd.toFixed(4)})`, [`maxCostUsdPerRun=${ctx.config.limits.maxCostUsdPerRun}`]);
      }
    }
  }

  // Any remaining non-terminal tasks (e.g. blocked) determine exit code 2 if none can proceed.
  const remaining = ctx.store.listTasks(ctx.taskSet).filter((t) => !['done', 'accepted'].includes(t.status));
  if (remaining.some((t) => t.status === 'blocked' || t.status === 'failed')) {
    return { exitCode: 2, status: 'error', processed, reason: 'some tasks remain blocked/failed' };
  }
  return { exitCode: 0, status: 'done', processed };
}

export const runRalph = runRalphLoop;
