import {enabled as reassessmentEnabled,prepareAttempt,resumeAttempt,supersedeTree} from '../goals/reassessment.js';
import {readHandoff,controllerContract,executionPlan} from '../goals/continuity.js';
import {actionable,adjudicate,consume,pending,requestClaims,StaleDecision} from '../advisor/adjudication.js';
import {pivot as pivotSchema} from './boundary.js';
import { document, observations, sourceEvidence } from '../advisor/evidence.js';
import { runControl, verdictOf } from '../control-response.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { evaluateAcceptance, parseAcceptanceSpec } from '../acceptance.js';
import { launchAgentSession, runAgentSession, RunCeilingError, type AgentSessionHandle } from '../agent-session.js';
import {
  runAdvisorPostReview,
  runAdvisorPreReview,
  type AdvisorSessionResult,
  type AdvisorSessionRunner,
  type PostReviewResult,
  type PreReviewResult,
} from '../advisor/index.js';
import type { CliOverrides, Config, ModelRoleName, PreReviewMode } from '../config.js';
import { taskCapacity, isFlexVariant, resolveSession, resolveVerify, standardFlexVariant } from '../config.js';
import { getProvider } from '../providers/index.js';
import { prepareReviewDiff } from '../review-diff.js';
import { classifyFailure, type ErrorCategory, type FailureEvidence } from '../classify.js';
import {
  changedFilesSince,
  commitAll,
  commitExactTree,
  commitTreeRevision,
  checkpointPrefix,
  createCheckpoint,
  currentBranch,
  diffProtectedSnapshots,
  dirtyFiles,
  EMPTY_TREE_SHA,
  git,
  guardGitignore,
  headSha,
  restoreCheckpoint,
  snapshotProtectedDocs,
  worktreeRevision,
  type CommitOutcome,
} from '../git.js';
import {
  collectDirtyPreviouslyProtectedPaths,
  parsePersistedSnapshot,
  unionProtectedPaths,
} from '../goals/design.js';
import type { GoalVerifyPlan } from '../goals/verify.js';
import { liveProgress } from '../monitors/live-progress.js';
import { fireHook, type HookName } from '../hooks.js';
import type { Logger } from '../logger.js';
import { isCriticalWatchEvent } from '../monitors/watch.js';
import { performKillAndRerun, TimeoutCheckMonitor } from '../monitors/timeout-check.js';
import type { Paths } from '../paths.js';
import { buildRepoMap } from '../repomap.js';
import { parseResultBlock } from '../result.js';
import { patchRoadmapFile } from '../roadmap.js';
import type { SessionOutcome } from '../session.js';
import { notifySlack, slackProject, type SlackEvent } from '../slack.js';
import type { ModeScope, SymphonyStore, TaskRow } from '../store/index.js';
import { parseFrontMatter, type Task } from '../tasks.js';
import { UsageError, sleep, squash, stamp } from '../util.js';
import { runCheck } from '../pilot/snapshot.js';
import { OperatorStop, checkInterruption } from '../quit.js';
import {
  buildExecutionPrompt,
  buildFinishBoundaryPrompt,
  buildRepairPrompt,
  buildStartBoundaryPrompt,
  buildTimeoutCheckPrompt,
  parseBoundaryResponse,
  type BoundaryResponse,
} from './boundary.js';
import { buildContextPack, consumeSteeringForPack, evidenceOnlyPrompt } from './context.js';
import { applyPivotProposal, validatePivotProposal, type PivotProposal } from './pivot.js';

export interface RunControl {
  pauseRequested: boolean;
  wrapUpRequested: boolean;
  stopRequested: boolean;
  forceStopRequested: boolean;
  pauseAtTask?: string;
  poll?: () => void;
  retryWait?: AbortController;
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
  replan?: boolean;
  baseline?: string;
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
  review?:import('../goals/handoff.js').OwnerReview;
  exitCode: number;
  status: 'done' | 'paused' | 'halted' | 'stopped' | 'error';
  halt?: RalphHalt;
  processed: number;
  reason?: string;
}

export interface SharedRunCtx extends RalphRunOptions {
  control: RunControl;
  flags: RalphFlags;
  modeScope: ModeScope;
  goal: string;
  taskBodies: Map<string, string>;
  exclude: string[];
  protectedPaths: string[];
}

export interface FinalizeTxInfo {
  effectiveCommitSha: string | null;
  commitTreeSha: string;
  nonProtectedTreeSha: string;
  baseSha: string;
}

export interface RunTaskOptions {
  /** Override pre-review mode (in goals mode: auto -> advisor_only when planner===author, else full). */
  preReviewMode?: PreReviewMode;
  /** Additive human-authored verification plan for goals mode (never replaced by task overrides). */
  verifyPlan?: GoalVerifyPlan;
  /** Additional advisory check hints injected into execution prompt only (never run by daemon). */
  suggestedChecks?: string[];
  /** Selection rationale & deferred alternatives forwarded to Advisor pre-review in goals mode. */
  selectionContext?: string;
  /** Invoked inside the single finalization SQLite transaction right after marking the task done. */
  onFinalizeInTx?: (info: FinalizeTxInfo) => void;
}

export interface TaskOutcome {
  review?:import('../goals/handoff.js').OwnerReview;
  kind: 'done' | 'blocked' | 'failed' | 'paused' | 'halted' | 'pivot';
  halt?: RalphHalt;
  summary?: string;
  protectedDrift?: boolean;
  reassessed?:boolean;
  finalCommitSha?: string | null;
  commitTreeSha?: string;
  nonProtectedTreeSha?: string;
  verifySummary?: string;
}

export interface LoopBudgetState {
  processed: number;
  consecutiveFailures: number;
  budgetCloseSent: boolean;
  maxTasks: number;
}

// ── Outcome / classification / event helpers ──────────────────────────────────

export function outcomeEvidence(outcome: SessionOutcome): FailureEvidence {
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

export function fatalCategory(config: Config, category: ErrorCategory): boolean {
  return config.halt.onCategories.includes(category);
}

export function addEvent(ctx: SharedRunCtx, input: { taskId?: string; sessionId?: string; type: string; level?: string; message: string; payload?: unknown }): void {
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

export async function slackNotify(ctx: SharedRunCtx, event: SlackEvent, title: string, lines: string[] = [], taskId?: string): Promise<void> {
  if (ctx.modeScope === 'goals' && ctx.flags.dryRun) return;
  if (!ctx.config.slack.enabled) return;
  try {
    await notifySlack(ctx.config.slack, {
      event,
      title,
      lines,
      project: slackProject(ctx.config.slack, ctx.paths.root),
      ...(taskId ? { taskId } : {}),
    } as never, { signal: ctx.signal }, (m) => ctx.log.warn(m));
  } catch (e) {
    ctx.log.warn(`slack ${event}: ${(e as Error).message}`);
  }
}

export function fireLifecycleHook(ctx: SharedRunCtx, name: HookName, vars: Record<string, string>): void {
  if (ctx.modeScope === 'goals' && ctx.flags.dryRun) return;
  fireHook(ctx.config, name, { SYMPHONY_ROOT: ctx.paths.root, ...vars }, (m) => ctx.log.warn(m));
}

export function haltResult(ctx: SharedRunCtx, halt: RalphHalt, exitCode = 3, processed = 0): RalphRunResult {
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

export function resolveFlexDecision(config: Config, variant: string | undefined, category: ErrorCategory, message: string): FlexDecision {
  if (!isFlexCapacityFailure(category, message)) return { action: 'fail' };
  const v = variant?.trim();
  if (!v || !isFlexVariant(config, v)) return { action: 'fail' };
  if (config.flex.onUnavailable === 'block') return { action: 'block' };
  const standardVariant = standardFlexVariant(config, v);
  if (config.flex.onUnavailable === 'standard') return { action: 'standard', standardVariant };
  if (config.flex.maxWaitMin > 0) {
    return { action: 'wait', waitMs: config.flex.maxWaitMin * 60_000, standardVariant };
  }
  return { action: 'wait', waitMs: 0, standardVariant };
}

function applyStandardVariant(config: Config, variant: string | undefined, standardVariant: string | undefined): string | undefined {
  return standardVariant ?? (variant === undefined ? config.flex.standardVariant : standardFlexVariant(config, variant));
}

// ── Auxiliary session runner ───────────────────────────────────────────────────

export function makeRunner(ctx: SharedRunCtx, opts: { retry?: boolean } = {}): AdvisorSessionRunner {
  return async (req): Promise<AdvisorSessionResult> => {
    if (req.kind === 'art_pass') {
      const reviewer = resolveSession(ctx.config, { role: req.role, cli: ctx.cli, env: ctx.env }).spec;
      const contributors = new Set(ctx.store.listTasks(ctx.taskSet, { modeScope: ctx.modeScope })
        .filter(t => req.taskId === 'art_pass' ? ['done', 'accepted'].includes(t.status)
          : t.id === req.taskId || t.parent_id === req.taskId).map(t => t.id));
      const sameProducer = ctx.store.listSessions({ taskSet: ctx.taskSet }).some(s =>
        !!s.task_id && contributors.has(s.task_id) && ['execution', 'nudge', 'verify_repair'].includes(s.kind)
        && s.provider.trim().toLowerCase() === reviewer.providerName.trim().toLowerCase()
        && (!s.model?.trim() || !reviewer.model?.trim() || s.model.trim().toLowerCase() === reviewer.model.trim().toLowerCase()));
      if (sameProducer) return { ok: false, text: '', error: 'Art unassessed: choose an independent reviewer model', haltCategory: 'review_unavailable' };
    }
    const attempts = req.singleAttempt || opts.retry === false ? 1 : Math.max(1, ctx.config.retry.maxAttempts);
    let lastError = '';
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let res;
      try {
        ctx.control.poll?.();
        res = await runAgentSession({
          signal: ctx.signal,
          paths: ctx.paths,
          config: ctx.config,
          store: ctx.store,
          runId: ctx.runId,
          taskSet: ctx.taskSet,
          taskId: req.taskId ?? null,
          fixtureTaskId: req.singleAttempt?'adjudication-'+(req.taskId??req.kind):req.taskId??req.kind,
          kind: req.kind,
          role: req.role,
          prompt: req.prompt,attachments:req.attachments,onRegistered:req.onRegistered,
          readOnly: true,
          timeoutMin: req.timeoutMin,
          cli: ctx.cli,
          env: ctx.env,
          log: ctx.log,
        });
      } catch (e) {
        if (e instanceof RunCeilingError) {
          return { ok: false, text: '', error: e.message, haltCategory: 'budget' };
        }
        throw e;
      }
      if (res.outcome.result.ok) {
        return { ok: true, fixture:res.provider.name==='fake', sessionId:res.id, text: res.outcome.result.text || res.outcome.allText, costUsd: res.outcome.costUsd };
      }
      const classified = classifyFailure(outcomeEvidence(res.outcome), ctx.config.halt.onCategories);
      lastError = `${classified.category}: ${classified.message}`;
      if (fatalCategory(ctx.config, classified.category)) return { ok: false, text: res.outcome.result.text || res.outcome.allText, costUsd: res.outcome.costUsd, error: lastError };
      if (!classified.transient || attempt >= attempts) return { ok: false, text: res.outcome.result.text || res.outcome.allText, costUsd: res.outcome.costUsd, error: lastError };
      await waitForRetry(ctx, retryDelayMs(ctx.config.retry, attempt, classified.retryAfterSec));
    }
    return { ok: false, text: '', error: lastError || 'auxiliary session failed' };
  };
}

async function waitForRetry(ctx: SharedRunCtx, ms: number): Promise<void> {
  const wait = ctx.control.retryWait = new AbortController();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, wait.signal]) : wait.signal;
  try {
    if (!ctx.control.pauseRequested) await (ctx.paths.pilot?.budget?.wait(ms, signal) ?? sleep(ms, signal));
    checkInterruption(ctx.signal);
    if (ctx.control.pauseRequested) throw new OperatorStop('boundary');
  } finally {
    ctx.control.retryWait = undefined;
  }
}

export function evidenceMode(config: Config, role: ModelRoleName, overrides: Pick<SharedRunCtx, 'cli' | 'env'> = {}): boolean {
  const { spec } = resolveSession(config, { role, cli: overrides.cli, env: overrides.env, readOnly: true });
  return getProvider(spec.providerName).readOnlyEnforcement !== 'flags';
}

// ── Fingerprint, candidate trees & approval binding ───────────────────────────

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

/**
 * Compute the full candidate commit tree (`commitTreeSha`) for Advisor review and finalization.
 * When `protectedPaths` is non-empty, preserves `HEAD`'s exact blobs for protected docs so
 * `commitExactTree` never deletes tracked planning files or sweeps in uncommitted operator edits.
 */
export function candidateTreeForReview(
  paths: Paths,
  config: Config,
  taskId: string,
  taskRow: TaskRow | undefined,
  protectedPaths: string[] = [],
): { tree: string; ref?: string } | undefined {
  if (config.git.checkpointMode === 'ref') {
    const refs: string[] = [];
    const prefix = checkpointPrefix(taskId, paths.pilot?.row.id);
    if (paths.pilot && !taskRow?.checkpoint_ref?.startsWith(prefix)) return undefined;
    if (taskRow?.checkpoint_ref) refs.push(taskRow.checkpoint_ref);
    const listed = git(paths.root, ['for-each-ref', '--sort=-creatordate', '--format=%(refname)', prefix]);
    if (!paths.pilot && listed.code === 0 && listed.stdout) refs.push(...listed.stdout.split('\n').filter(Boolean));
    for (const ref of refs) {
      const tree = git(paths.root, ['rev-parse', '--verify', `${ref}^{tree}`]);
      if (tree.code === 0 && tree.stdout) return { tree: tree.stdout, ref };
    }
  }
  if (paths.pilot) return undefined;
  const rev = protectedPaths.length
    ? commitTreeRevision(paths.root, protectedPaths)
    : worktreeRevision(paths.root);
  if (rev) return { tree: rev.tree };
  const head = headSha(paths.root);
  if (!head) return undefined;
  const headTree = git(paths.root, ['rev-parse', `${head}^{tree}`]);
  return headTree.code === 0 && headTree.stdout ? { tree: headTree.stdout } : undefined;
}

export function diffForReview(root: string, baseSha: string | null | undefined, candidateTree: string, excludePaths: string[] = []): string | undefined {
  const result = prepareReviewDiff(root, baseSha, candidateTree, excludePaths, Infinity, true);
  return result.ok ? result.diff : undefined;
}

/** Verify the candidate commit tree still equals `approved_tree_sha`; invalidates approval on drift. */
export function verifyApprovedTree(
  store: SymphonyStore,
  paths: Paths,
  config: Config,
  taskId: string,
  taskSet: string,
  protectedPaths: string[] = [],
): { ok: boolean; currentTree?: string; approvedTree?: string; invalidated: boolean } {
  const row = store.getTask(taskId, taskSet);
  const approvedTree = row?.approved_tree_sha ?? undefined;
  if (!approvedTree) return { ok: false, invalidated: false };
  const worktree = (protectedPaths.length
    ? commitTreeRevision(paths.root, protectedPaths)
    : worktreeRevision(paths.root))?.tree;
  let refCandidate: string | undefined;
  if (config.git.checkpointMode === 'ref') {
    if (row?.checkpoint_ref) {
      const resolved = git(paths.root, ['rev-parse', '--verify', `${row.checkpoint_ref}^{tree}`]);
      refCandidate = resolved.code === 0 ? resolved.stdout : '__missing_checkpoint_ref__';
    } else {
      refCandidate = candidateTreeForReview(paths, config, taskId, row, protectedPaths)?.tree;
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

// ── Shared loop controls, budgets & failure isolation ─────────────────────────

export {
  collectDirtyPreviouslyProtectedPaths,
  parsePersistedSnapshot,
  unionProtectedPaths,
};

/** Compute run-wide execution usage (sessions, tokens, unmetered sessions) independent of USD cost. */
export function runExecutionUsage(store: SymphonyStore, runId: string): {
  sessions: number;
  unmeteredSessions: number;
  totalTokens: number;
} {
  const rows = store.listSessions({ runId });
  let unmeteredSessions = 0;
  let totalTokens = 0;
  for (const s of rows) {
    if (s.cost_usd === null || s.cost_usd === undefined) unmeteredSessions += 1;
    totalTokens += Number(s.input_tokens ?? 0) + Number(s.output_tokens ?? 0) + Number(s.reasoning_tokens ?? 0);
  }
  return { sessions: rows.length, unmeteredSessions, totalTokens };
}

/** Check USD cost, session count, and token ceilings for the active run. */
export function checkRunCeilings(ctx: SharedRunCtx, taskId?: string): RalphHalt | undefined {
  if (ctx.config.limits.maxCostUsdPerRun > 0) {
    const run = ctx.store.getRun(ctx.runId);
    if (run && run.total_cost_usd >= ctx.config.limits.maxCostUsdPerRun) {
      return {
        category: 'budget',
        reason: `run cost $${run.total_cost_usd.toFixed(4)} reached maxCostUsdPerRun (${ctx.config.limits.maxCostUsdPerRun})`,
        ...(taskId ? { taskId } : {}),
      };
    }
  }
  if (ctx.config.limits.maxSessionsPerRun > 0 || ctx.config.limits.maxTokensPerRun > 0) {
    const usage = runExecutionUsage(ctx.store, ctx.runId);
    if (ctx.config.limits.maxSessionsPerRun > 0 && usage.sessions >= ctx.config.limits.maxSessionsPerRun) {
      return {
        category: 'budget',
        reason: `run session count ${usage.sessions} reached maxSessionsPerRun (${ctx.config.limits.maxSessionsPerRun}; unmetered=${usage.unmeteredSessions}, tokens=${usage.totalTokens})`,
        ...(taskId ? { taskId } : {}),
      };
    }
    if (ctx.config.limits.maxTokensPerRun > 0 && usage.totalTokens >= ctx.config.limits.maxTokensPerRun) {
      return {
        category: 'budget',
        reason: `run token usage ${usage.totalTokens} reached maxTokensPerRun (${ctx.config.limits.maxTokensPerRun}; sessions=${usage.sessions}, unmetered=${usage.unmeteredSessions})`,
        ...(taskId ? { taskId } : {}),
      };
    }
  }
  return undefined;
}

// Freshness checks also run under SQLite transactions. Keep checkpointing and status changes outside them.
function protectedChanges(ctx: SharedRunCtx, taskId: string) {
  ctx.paths.pilot?.assertCurrent();
  const row = ctx.store.getTask(taskId, ctx.taskSet);
  const pre = parsePersistedSnapshot(row?.pre_protected_snapshot_json);
  const effectiveProtected = unionProtectedPaths(ctx.protectedPaths, pre);
  const files = effectiveProtected.length && pre
    ? diffProtectedSnapshots(pre, snapshotProtectedDocs(ctx.paths.root, effectiveProtected))
    : [];
  return { files, effectiveProtected };
}

export function checkProtectedDrift(ctx: SharedRunCtx, taskId: string): { drifted: boolean; files: string[]; checkpointRef?: string } {
  const { files, effectiveProtected } = protectedChanges(ctx, taskId);
  if (!files.length) return { drifted: false, files: [] };
  const cp = createCheckpoint(ctx.paths.root, taskId, 'protected-drift', { preserveHeadFor: effectiveProtected, workspaceId: ctx.paths.pilot?.row.id });
  const detail = `protected_docs_modified: ${files.join(', ')} changed during ${taskId}; refused to commit or revert protected docs${cp ? ` (non-protected code preserved at ${cp.ref})` : ''}. Run \`symphony run --replan\` to keep doc edits and replan, or revert doc edits and retry.`;
  ctx.store.updateTask(taskId, ctx.taskSet, { status: 'blocked', summary: detail });
  addEvent(ctx, { taskId, type: 'protected_docs_modified', level: 'error', message: detail, payload: { files, checkpointRef: cp?.ref ?? null } });
  return { drifted: true, files, checkpointRef: cp?.ref };
}

/** Preserve unsuccessful edits before allowing a different task into this checkout. */
export function isolateFailedWork(ctx: SharedRunCtx, task: Task): string | undefined {
  ctx.paths.pilot?.assertCurrent();
  const row = ctx.store.getTask(task.id, ctx.taskSet);
  if (ctx.paths.pilot && !row?.pre_task_ref?.startsWith(checkpointPrefix(task.id, ctx.paths.pilot.row.id))) {
    return 'Missing or foreign pilot checkpoint';
  }
  if (!row?.pre_task_ref || !row.branch || currentBranch(ctx.paths.root) !== row.branch) {
    return `Cannot establish checkout ownership for ${task.id}; leaving worktree untouched`;
  }
  const preProtected = parsePersistedSnapshot(row.pre_protected_snapshot_json);
  const effectiveProtected = unionProtectedPaths(ctx.protectedPaths, preProtected);
  if (effectiveProtected.length && preProtected) {
    const live = snapshotProtectedDocs(ctx.paths.root, effectiveProtected);
    const drifted = diffProtectedSnapshots(preProtected, live);
    if (drifted.length) {
      return `protected_docs_modified during ${task.id} (${drifted.join(', ')}); refusing automatic restoration so operator edits are preserved`;
    }
  }
  const failed = createCheckpoint(ctx.paths.root, task.id, `failed-${stamp()}`, {
    workspaceId: ctx.paths.pilot?.row.id,
    ...(effectiveProtected.length ? { preserveHeadFor: effectiveProtected } : {}),
  });
  if (!failed) return `Could not preserve failed work for ${task.id}; leaving worktree untouched`;
  const restored = restoreCheckpoint(ctx.paths.root, row.pre_task_ref, failed, row.branch, {
    ...(effectiveProtected.length ? { skipPaths: effectiveProtected, allowProtectedDrift: false, preProtectedSnapshot: preProtected } : {}),
    runId: ctx.runId,
    allowHeadAdvance: !ctx.paths.pilot,
  });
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

/** Also used between reviews and after planning, where budget checks differ. */
export function quitAtBoundary(ctx: SharedRunCtx, processed: number, nextTaskId?: string): RalphRunResult | undefined {
  ctx.control.poll?.();
  checkInterruption(ctx.signal);
  const c = ctx.control;
  if (c.forceStopRequested) return { exitCode: 0, status: 'stopped', processed };
  if (c.pauseRequested || c.stopRequested || c.wrapUpRequested || (nextTaskId && nextTaskId === c.pauseAtTask))
    return { exitCode: 0, status: 'paused', processed };
}

/** Unified pre-task control & budget checks shared by roadmap and goals loops. */
export async function checkLoopControlsAndBudgets(
  ctx: SharedRunCtx,
  state: LoopBudgetState,
  opts: { nextTaskId?: string; enforceMaxTasks?: boolean } = {},
): Promise<RalphRunResult | undefined> {
  const quit = quitAtBoundary(ctx, state.processed, opts.nextTaskId);
  if (quit) return quit;
  if (opts.enforceMaxTasks !== false && state.maxTasks > 0 && state.processed >= state.maxTasks) {
    return { exitCode: 0, status: 'paused', processed: state.processed, reason: `maxTasksPerRun (${state.maxTasks}) reached` };
  }
  const ceilingHalt = checkRunCeilings(ctx, opts.nextTaskId);
  if (ceilingHalt) {
    await slackNotify(ctx, 'budgetExceeded', `Run budget/ceiling exceeded`, [ceilingHalt.reason]);
    return haltResult(ctx, ceilingHalt, 3, state.processed);
  }
  return undefined;
}

/** Unified post-task outcome handling (isolation, hooks, Slack, consecutive failures, 80% budget alert). */
export async function finalizeTaskOutcome(
  ctx: SharedRunCtx,
  task: Task,
  outcome: TaskOutcome,
  state: LoopBudgetState,
): Promise<RalphRunResult | undefined> {
  if (outcome.kind === 'halted') {
    const result=haltResult(ctx, outcome.halt!, 3, state.processed);
    if(outcome.review)result.review=outcome.review;
    return result;
  }
  if (outcome.kind === 'paused') {
    return { exitCode: 0, status: ctx.control.forceStopRequested ? 'stopped' : 'paused', processed: state.processed,
      ...(outcome.summary ? { reason: outcome.summary } : {}),...(outcome.review?{review:outcome.review}:{}) };
  }
  state.processed += 1;
  if(outcome.kind==='pivot' && outcome.reassessed)return;
  if(outcome.kind==='pivot'){
    const why=isolateFailedWork(ctx,task);
    if(why)return haltResult(ctx,{category:'git',reason:why,taskId:task.id},3,state.processed);
    ctx.store.transaction(()=>{
      supersedeTree(ctx.store,ctx.taskSet,task.id,outcome.summary ?? 'Strategy rejected');
      ctx.store.addNote({taskSet:ctx.taskSet,modeScope:'goals',taskId:task.id,runId:ctx.runId,
        category:'remediation',kind:'decision',title:'Pivot requested for '+task.id,importance:3,
        content:'Return to selection. Explain changed assumptions and reuse. Do not repeat without new evidence. '+outcome.summary});
    });
    return;
  }
  const taskRow = ctx.store.getTask(task.id, ctx.taskSet);
  const statusLabel = outcome.kind === 'done' ? 'done' : outcome.kind === 'blocked' ? 'blocked' : 'failed';
  if (outcome.kind !== 'done' && outcome.review?.gate!=='Reassessment' && !outcome.protectedDrift && (ctx.config.git.checkpointMode === 'ref' || ctx.config.execution.onBlocked === 'continue')) {
    const reason = isolateFailedWork(ctx, task);
    if (reason) return haltResult(ctx, { category: 'git', reason, taskId: task.id }, 3, state.processed);
  }
  fireLifecycleHook(ctx, 'afterTask', {
    SYMPHONY_TASK: task.id,
    SYMPHONY_TITLE: task.title,
    SYMPHONY_STATUS: statusLabel,
    SYMPHONY_COST: String(ctx.store.listSessions({ taskSet: ctx.taskSet, taskId: task.id }).reduce((a, s) => a + Number(s.cost_usd ?? 0), 0).toFixed(4)),
  });
  if (outcome.kind === 'done') {
    liveProgress.get(ctx.paths)?.milestone(task.id, 'Completed');
    await slackNotify(ctx, 'taskDone', `${task.id} — ${task.title}`, [outcome.summary ?? taskRow?.summary ?? ''], task.id);
    state.consecutiveFailures = 0;
  } else if (outcome.kind === 'blocked' || outcome.kind === 'failed') {
    if (outcome.kind === 'blocked') {
      fireLifecycleHook(ctx, 'onBlocked', { SYMPHONY_TASK: task.id, SYMPHONY_STATUS: statusLabel, SYMPHONY_REASON: outcome.summary ?? '' });
    }
    await slackNotify(ctx, outcome.kind === 'blocked' ? 'taskBlocked' : 'taskFailed', `${task.id} — ${task.title} ${statusLabel}`, [outcome.summary ?? ''], task.id);
    state.consecutiveFailures += 1;
    if (outcome.review?.gate==='Reassessment' || outcome.protectedDrift || ctx.config.execution.onBlocked === 'stop') {
      return { exitCode: 2, status: 'error', review:outcome.review, processed: state.processed, reason: outcome.summary ?? `task ${task.id} ${outcome.kind}` };
    }
    if (state.consecutiveFailures >= ctx.config.halt.maxConsecutiveFailures) {
      return haltResult(ctx, { category: 'consecutive_failures', reason: `${state.consecutiveFailures} consecutive task failures; last: ${task.id} ${outcome.kind}`, taskId: task.id }, 3, state.processed);
    }
  }
  if (ctx.config.limits.maxCostUsdPerRun > 0 && !state.budgetCloseSent) {
    const run = ctx.store.getRun(ctx.runId);
    if (run && run.total_cost_usd >= ctx.config.limits.maxCostUsdPerRun * 0.8) {
      state.budgetCloseSent = true;
      await slackNotify(ctx, 'budgetClose', `Approaching run budget ($${run.total_cost_usd.toFixed(4)})`, [`maxCostUsdPerRun=${ctx.config.limits.maxCostUsdPerRun}`]);
    }
  }
  return quitAtBoundary(ctx, state.processed);
}

// ── Task body & timeoutCheck-wrapped execution ───────────────────────────────

function taskBody(ctx: SharedRunCtx, task: Task): string {
  const fromMap = ctx.taskBodies.get(task.id);
  if (fromMap !== undefined) return fromMap;
  if (task.taskFile && existsSync(task.taskFile)) return parseFrontMatter(readFileSync(task.taskFile, 'utf8')).body;
  return ctx.store.getTask(task.id, ctx.taskSet)?.spec_markdown ?? '';
}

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

function timeoutEvidence(ctx: SharedRunCtx, sessionId: string, handle: AgentSessionHandle, startedAt: number, lastCheckEvents: number): string {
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

class RepairDrift extends Error {}
class RepairBlocked extends Error {}

async function runExecutionWithTimeoutCheck(
  ctx: SharedRunCtx,
  task: Task,
  parentRow: TaskRow,
  item: TaskRow,
  role: ModelRoleName | undefined,
  prompt: string,
  opts: { reserve: () => void; kind?: 'execution' | 'nudge' | 'verify_repair'; variantOverride?: string; timeoutMin?: number },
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
    const guardRepair = () => {
      if (opts.kind !== 'verify_repair') return;
      const drift = checkProtectedDrift(ctx, task.id);
      if (drift.drifted) throw new RepairDrift('protected_docs_modified: ' + drift.files.join(', '));
    };
    // A fresh writable nudge, repair or timeout rerun is another work unit.
    if (quitAtBoundary(ctx, 0)) throw new OperatorStop('boundary');
    guardRepair();
    opts.reserve();
    if (ctx.modeScope === 'goals') {
      const reset = { verification_state: 'unverified', verified_tree_sha: null };
      ctx.store.updateTask(task.id, ctx.taskSet, reset);
      if (item.id !== task.id) ctx.store.updateTask(item.id, ctx.taskSet, reset);
    }
    const handle = launchAgentSession({
      signal: ctx.signal,
      paths: ctx.paths,
      config: ctx.config,
      store: ctx.store,
      runId: ctx.runId,
      taskSet: ctx.taskSet,
      taskId: item.id,
      fixtureTaskId: item.id,
      kind: opts.kind ?? 'execution',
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
              ...(ctx.paths.pilot ? {cli: ctx.cli, env: ctx.env} : {}),
              signal: ctx.signal ? AbortSignal.any([checkAbort.signal, ctx.signal]) : checkAbort.signal,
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
            checkpoint: () => createCheckpoint(ctx.paths.root, task.id, `timeout-${handle.id}`, {
            workspaceId: ctx.paths.pilot?.row.id,
              ...(ctx.protectedPaths.length ? { preserveHeadFor: ctx.protectedPaths } : {}),
            })?.ref,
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
      guardRepair();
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
      return runAttempt();
    }
    return base;
  };

  return runAttempt();
}

// ── Checkpointing & verification ──────────────────────────────────────────────

function renderCommitMessage(template: string, id: string, title: string, status: string): string {
  return template.replace(/\{id\}/g, id).replace(/\{title\}/g, title).replace(/\{status\}/g, status);
}

function checkpointSlice(
  ctx: SharedRunCtx,
  task: Task,
  item: TaskRow,
  sliceIndex: number,
  done: boolean,
  expectedBranch: string,
): { commit?: CommitOutcome; checkpointRef?: string } {
  if (ctx.config.git.checkpointMode === 'ref') {
    const cp = createCheckpoint(ctx.paths.root, task.id, `slice-${sliceIndex}`, {
      workspaceId: ctx.paths.pilot?.row.id,
      ...(ctx.protectedPaths.length ? { preserveHeadFor: ctx.protectedPaths } : {}),
    });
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
    ...(ctx.protectedPaths.length ? { preserveHeadFor: ctx.protectedPaths, preserveIndexFor: ctx.protectedPaths, runId: ctx.runId } : {}),
  });
  return { commit };
}

async function runSingleVerifyWithRepair(
  ctx: SharedRunCtx,
  task: Task,
  item: TaskRow,
  command: string,
  timeoutMin: number,
  sessionId: string | undefined,
  baseSha: string | undefined,
  reserve: () => void,
  variantOverride?: string,
  planBudget?: { remaining: number },
): Promise<{ ok: boolean; summary: string; restart?: boolean }> {
  const timeoutMs = Math.max(1000, Math.round(timeoutMin * 60_000));
  const verify = () => runCheck(ctx.paths,command,timeoutMs,{signal:ctx.signal,exclude:ctx.exclude,scenario:item.id,criterion:command});
  let res = await verify();
  if (ctx.paths.pilot && res.code===null) throw new RepairBlocked('Check inconclusive: '+res.output);
  if (!res.ok && ctx.config.verify.repair && ctx.config.verify.repairAttempts > 0) {
    for (let attempt = 1; attempt <= ctx.config.verify.repairAttempts; attempt++) {
      if (planBudget && planBudget.remaining <= 0) break;
      if (planBudget) planBudget.remaining--;
      addEvent(ctx, { taskId: item.id, type: 'status', message: `verify failed (exit ${res.code ?? 'none'}); starting repair session ${attempt}/${ctx.config.verify.repairAttempts}` });
      const changed = changedFilesSince(ctx.paths.root, baseSha, ctx.exclude);
      const protectedNote = ctx.protectedPaths.length
        ? `\n\nDo NOT modify protected human-authored documents: ${ctx.protectedPaths.join(', ')}.`
        : '';
      const prompt = `${buildRepairPrompt({
        taskId: item.id,
        taskTitle: item.title,
        taskSpec: taskBody(ctx, task),
        verifyCommand: command,
        verifyOutput: res.output,
        changedFiles: changed,
      })}${protectedNote}`;
      const parent = ctx.store.getTask(task.id, ctx.taskSet)!;
      const repair = await runExecutionWithTimeoutCheck(ctx, task, parent, item, undefined, prompt, {
        kind: 'verify_repair', variantOverride, reserve, timeoutMin: ctx.config.verify.repairTimeoutMin,
      });
      if (repair.blockedReason || repair.reportedStatus === 'blocked') {
        throw new RepairBlocked(repair.blockedReason || repair.summary);
      }
      if (!repair.providerResultOk || repair.reportedStatus !== 'done') break;
      if (planBudget) return { ok: false, restart: true, summary: 'repair completed, restarting all checks' };
      res = await verify();
      if (ctx.paths.pilot && res.code===null) throw new RepairBlocked('Check inconclusive: '+res.output);
      if (res.ok) break;
    }
  }
  ctx.store.addEvent({
    runId: ctx.runId,
    taskSet: ctx.taskSet,
    taskId: item.id,
    sessionId: sessionId ?? null,
    type: 'status',
    level: res.ok ? 'info' : 'error',
    message: `verify ${res.ok ? 'passed' : 'failed'}: ${command}`,
  });
  return {
    ok: res.ok,
    summary: `${command}: ${res.ok ? 'pass' : `fail (exit ${res.code ?? 'none'})`}${res.output ? ` — ${squash(res.output, 300)}` : ''}`,
  };
}

export function currentVerification(row: Pick<TaskRow,'verification_state'|'verified_tree_sha'>, tree?: string) {
  return !!tree && row.verification_state === 'passed' && row.verified_tree_sha === tree;
}

async function verifyAndGate(
  ctx: SharedRunCtx,
  task: Task,
  item: TaskRow,
  sessionId: string | undefined,
  baseSha: string | undefined,
  opts: { variantOverride?: string; verifyPlan?: GoalVerifyPlan; deferProfiles?: boolean; intermediate?: boolean; repairBudget: { remaining: number }; reserve: () => void },
): Promise<{ ok: boolean; blocked: boolean; verifyOk: boolean; sliceTree?:string; verifySummary: string; gateSummary: string; reason?: string }> {
  let verifyOk = true;
  const verifySummaries: string[] = [];

  if (ctx.modeScope === 'goals') {
    // Goals mode: strictly human-authored additive VerifyPlan (baseline first, then allowlisted profiles).
    const intermediate = opts.intermediate && opts.verifyPlan?.intermediate;
    const steps = intermediate ? [intermediate] : (opts.deferProfiles ? opts.verifyPlan?.baseline : opts.verifyPlan?.all) ?? [];
    const budget = opts.repairBudget;
    let tree: string | undefined;
    if (opts.deferProfiles || intermediate) {
      const message = intermediate ? 'Intermediate child check only. Full verification pending at completion.'
        : 'Intermediate slice: task profiles deferred until completion';
      verifySummaries.push(message);
      addEvent(ctx, { taskId: item.id, sessionId, type: 'status', message });
    }
    if (!steps.length) verifySummaries.push('unverified: no verify command configured for this slice');
    for (let i = 0; i < steps.length; i++) {
      if (i === 0) tree = worktreeRevision(ctx.paths.root, ctx.exclude)?.tree;
      const step = steps[i];
      const result = await runSingleVerifyWithRepair(ctx, task, item, step.command, step.timeoutMin, sessionId, baseSha, opts.reserve, opts.variantOverride, budget);
      verifySummaries.push(`[${step.label}] ${result.summary}`);
      if (result.restart) { i = -1; continue; }
      if (!tree || worktreeRevision(ctx.paths.root, ctx.exclude)?.tree !== tree) {
        verifySummaries.push('candidate changed during verification');
        verifyOk = false;
        break;
      }
      if (!result.ok) { verifyOk = false; break; }
    }
    const state = !steps.length ? 'unverified' : verifyOk ? 'passed' : 'failed';
    const patch = { verification_state: state, verified_tree_sha: state === 'passed' ? tree : null };
    // A successful baseline is evidence for this child only. Never issue a
    // parent receipt until the selected profiles have run on the same tree.
    const pending = { verification_state: 'unverified', verified_tree_sha: null };
    // Lightweight success permits a checkpoint, never a verification receipt.
    if (item.id !== task.id) ctx.store.updateTask(item.id, ctx.taskSet, intermediate && verifyOk ? pending : patch);
    ctx.store.updateTask(task.id, ctx.taskSet, (opts.deferProfiles || intermediate) && verifyOk ? pending : patch);
    // Never execute LLM-emitted `symphony-acceptance` blocks inside synthesized `spec_markdown`!
    const body = taskBody(ctx, task);
    if (/^[ \t]*```[ \t]*symphony-acceptance\b/im.test(body)) {
      addEvent(ctx, {
        taskId: item.id,
        sessionId,
        type: 'warning',
        level: 'warning',
        message: `ignored LLM-generated symphony-acceptance block inside synthesized ${item.id} spec (daemon only executes human-authored GOALS.md gates)`,
      });
    }
    return {
      ok: verifyOk,
      blocked: false,
      verifyOk: state === 'passed',
      sliceTree: state==='passed'?tree:undefined,
      verifySummary: verifySummaries.join('; '),
      gateSummary: '',
    };
  }

  // Keep the successful roadmap verification tied to its reviewed candidate.
  const verifySpec = resolveVerify(ctx.config, task, ctx.paths.root);
  const runVerifyFn = (cmd: string, timeoutMs: number, env?: Record<string, string>) =>
    runCheck(ctx.paths,cmd,timeoutMs,{signal:ctx.signal,exclude:ctx.exclude,scenario:item.id,criterion:'acceptance'},env);
  if (verifySpec) {
    const stepRes = await runSingleVerifyWithRepair(ctx, task, item, verifySpec.command, verifySpec.timeoutMin, sessionId, baseSha, opts.reserve, opts.variantOverride);
    verifyOk = stepRes.ok;
    verifySummaries.push(stepRes.summary);
  } else {
    verifySummaries.push('no verify command configured');
  }

  const body = taskBody(ctx, task);
  const read = parseAcceptanceSpec(body);
  let gateSummary = '';
  let blocked = false;
  let ok = verifyOk;
  let reason: string | undefined;
  if (read.errors.length) {
    ok = false;
    blocked = true;
    reason = `invalid acceptance specification: ${read.errors.join('; ')}`;
    gateSummary = reason;
    addEvent(ctx, { taskId: item.id, sessionId, type: 'error', level: 'error', message: `task ${item.id}: ${reason}` });
  } else if (read.spec) {
    const revision = worktreeRevision(ctx.paths.root, ctx.exclude);
    if (!revision) throw new UsageError('could not snapshot worktree revision for acceptance gates');
    const evaluation = await evaluateAcceptance({
      signal: ctx.signal,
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
      addEvent(ctx, { taskId: item.id, sessionId, type: 'status', level: 'warning', message: reason });
    } else {
      ok = verifyOk;
    }
  }
  const verifiedTree=verifySpec&&ok?worktreeRevision(ctx.paths.root,ctx.exclude)?.tree:null;
  ctx.store.updateTask(task.id,ctx.taskSet,{verification_state:!verifySpec?'unverified':verifiedTree?'passed':'failed',
    verified_tree_sha:verifiedTree??null});
  return { ok, blocked, verifyOk, verifySummary: verifySummaries.join('; '), gateSummary, ...(reason ? { reason } : {}) };
}

// ── Subtask selection & creation ──────────────────────────────────────────────

function pendingSubtasks(ctx: SharedRunCtx, parentId: string): TaskRow[] {
  return ctx.store.pendingSubtasks(parentId, ctx.taskSet);
}

function selectReadySubtasks(ctx: SharedRunCtx, parentId: string): {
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

function createBoundarySubtasks(ctx: SharedRunCtx, parentId: string, subtasks: BoundaryResponse['subtasks'], repairs=0): string[] {
  if (!subtasks.length) return [];
  const existing = ctx.store.listTasks(ctx.taskSet, { modeScope: ctx.modeScope }).filter((t) => t.parent_id === parentId).length;
  const limit=taskCapacity(ctx.config,repairs).subtasks;
  if (existing + subtasks.length > limit) return [];
  const proposal: PivotProposal = {
    subtasks: subtasks.map((s) => ({ ...s, parent_id: parentId })),
  };
  const res = applyPivotProposal(ctx.store, ctx.taskSet, proposal, {
    parentTaskId: parentId,
    maxSubtaskDepth: ctx.config.limits.maxSubtaskDepth,
    maxSubtasksPerTask: limit,
    allowNonPendingParent: true,
    modeScope: ctx.modeScope,
    allowCrossTaskPivot: ctx.modeScope === 'roadmap',
    recordDecision: false,
  });
  if (!res.ok) {
    addEvent(ctx, { taskId: parentId, type: 'error', level: 'warning', message: `Start boundary subtasks rejected: ${res.reason ?? res.issues.join('; ')}` });
    return [];
  }
  return res.applied?.subtasks ?? [];
}

function resolveEffectivePreReviewMode(config: Config, modeScope: ModeScope, override?: PreReviewMode): 'full' | 'advisor_only' | 'off' {
  if (!config.advisor.enabled || !config.advisor.preReview) return 'off';
  if (modeScope !== 'goals') return 'full';
  const configured = override ?? config.goals.preReviewMode;
  if (configured === 'off') return 'off';
  if (configured === 'advisor_only' || configured === 'full') return configured;
  // `auto`: `advisor_only` when planner is Author, otherwise `full`.
  return config.goals.plannerRole === config.advisor.authorRole ? 'advisor_only' : 'full';
}

// ── Shared single-task Ralph + Advisor execution engine ───────────────────────

async function decidePivot(
  ctx: SharedRunCtx,
  task: Task,
  body: string,
  proposal: PivotProposal,
  eligible: boolean,
): Promise<{ outcome?: TaskOutcome; created: number }> {
  const { store, taskSet: set, config } = ctx;
  const options = {
    allowNonPendingParent: true,
    parentTaskId: task.id,
    maxSubtaskDepth: config.limits.maxSubtaskDepth,
    maxSubtasksPerTask: taskCapacity(config,store.getTask(task.id,set)?.post_rejections).subtasks,
    modeScope: ctx.modeScope,
    allowCrossTaskPivot: ctx.modeScope === 'roadmap',
  };
  const validate = (value: PivotProposal) => {
    if (!config.ralph.allowPivot || (!config.ralph.allowSubtasks && value.subtasks?.length))
      return 'Pivot disabled';
    const check = validatePivotProposal(store, set, value, options);
    return check.ok ? undefined : check.reason ?? check.issues.join('; ');
  };
  let reason = validate(proposal),
    decision: string | undefined,
    revalidate: (() => void) | undefined;
  const original = proposal;
  const graph = () => store.listTasks(set).map((t) => [t.id, t.sort_order, store.getTaskDependencies(set, t.id)]);
  const saved = pending(store, set, 'pivot', task.id);
  if (saved && (reason || !config.advisor.enabled || !config.ralph.consultAdvisorOnPivot))
    return {
      created: 0,
      outcome: {
        kind: 'halted',
        halt: { category: 'review_unavailable', reason: 'Pending pivot scope or policy changed' },
      },
    };
  if (!reason && config.advisor.enabled && config.ralph.consultAdvisorOnPivot) {
    const runner = makeRunner(ctx);
    const request = {
      kind: 'advisor_post' as const,
      role: config.advisor.advisorRole,
      taskId: task.id,
      timeoutMin: config.advisor.timeoutMin,
      prompt: [
        'You are the Advisor validating a proposed Ralph pivot (read-only).',
        ctx.goal,
        body,
        JSON.stringify(proposal),
        JSON.stringify(graph()),
        requestClaims,
        'Only pending tasks may be changed and the DAG must remain acyclic. Return only JSON {"verdict":"APPROVED|NEEDS_CHANGES","feedback":"..."}',
      ].join('\n'),
    };
    const check = (text: string) =>
      verdictOf(text, ['APPROVED', 'NEEDS_CHANGES']) ? undefined : 'Expected one pivot verdict';
    const res = await adjudicate(
      {
        store,
        set,
        config,
        mode: ctx.modeScope,
        gate: 'pivot',
        subject: task.id,
        cli: ctx.cli,
        env: ctx.env,
        originalProposal: proposal,
        binding: () => ({
          options,
          proposal: original,
          tree: worktreeRevision(ctx.paths.root, ctx.exclude)?.tree,
          graph: graph(),
          goal: ctx.goal,
        }),
        manifest: () => [document('task', body), document('dependencies', JSON.stringify(graph()))],
        current: () => !protectedChanges(ctx, task.id).files.length,
        claims: (text) => (eligible ? actionable(text, ['NEEDS_CHANGES']) : []),
        validate: check,
        amendment: (value) => {
          const parsed = pivotSchema.parse(value);
          const error = validate(parsed);
          if (error) throw Error(error);
          return parsed;
        },
      },
      runner,
      request,
      () => runControl(runner, request, check),
    );
    if (!res.ok && checkProtectedDrift(ctx, task.id).drifted)
      return { created: 0, outcome: protectedBlock(ctx, task.id) };
    if (!res.ok)
      return {
        created: 0,
        outcome: {
          kind: 'halted',
          halt: {
            category: res.haltCategory ?? 'advisor_unavailable',
            reason: res.error ?? 'Pivot unavailable',
            taskId: task.id,
          },
        },
      };
    decision = res.decision;
    revalidate = res.revalidate;
    const verdict = verdictOf(res.text, ['APPROVED', 'NEEDS_CHANGES'])!;
    if (verdict.verdict !== 'APPROVED') reason = verdict.feedback || 'Advisor rejected pivot';
    else if (res.amendment) proposal = pivotSchema.parse(res.amendment);
  }
  const result = store.transaction((): { created: number; outcome?: TaskOutcome } => {
    revalidate?.();
    consume(store, decision);
    if (!reason) {
      const applied = applyPivotProposal(store, set, proposal, options);
      if (applied.ok) {
        addEvent(ctx, {
          taskId: task.id,
          type: 'pivot',
          message: 'Ralph pivot applied: ' + JSON.stringify(applied.applied),
        });
        return { created: applied.applied?.subtasks.length ?? 0 };
      }
      reason = applied.reason ?? 'invalid pivot';
    }
    const summary = 'Unresolved Ralph End pivot: ' + reason;
    store.updateTask(task.id, set, { status: 'blocked', summary });
    store.addDecision({
      taskId: task.id,
      taskSet: set,
      kind: 'pivot',
      summary,
      rationale: JSON.stringify({ proposal, reason }),
    });
    addEvent(ctx, {
      taskId: task.id,
      type: 'pivot',
      level: 'warning',
      message: 'Ralph pivot rejected safely: ' + reason,
    });
    return { created: 0, outcome: { kind: 'blocked', summary } };
  });
  if (!result.outcome)
    await slackNotify(
      ctx,
      'ralphPivot',
      'Ralph pivot applied on ' + task.id,
      [proposal.summary ?? 'pending-task pivot'],
      task.id,
    );
  return result;
}

function protectedBlock(ctx: SharedRunCtx, id: string): TaskOutcome {
  return {
    kind: 'blocked',
    protectedDrift: true,
    summary: ctx.store.getTask(id, ctx.taskSet)?.summary ?? 'Protected documents changed',
  };
}

export async function runTask(ctx: SharedRunCtx, task: Task, opts: RunTaskOptions = {}): Promise<TaskOutcome> {
  try {
    const outcome = await executeTask(ctx, task, opts);
    if (outcome.kind === 'paused') pauseTask(ctx, task, false);
    return outcome;
  } catch (e) {
    if (e instanceof OperatorStop) {
      pauseTask(ctx, task, e.mode === 'wrap_up' && !ctx.control.forceStopRequested);
      throw e;
    }
    if (!(e instanceof StaleDecision)) throw e;
    if (checkProtectedDrift(ctx, task.id).drifted) return protectedBlock(ctx, task.id);
    return { kind: 'halted', halt: { category: 'review_unavailable', reason: e.message, taskId: task.id } };
  }
}

/** Interrupted work is resumable, never evidence of task success or failure.
 * Keep reviewing/finalizing and any bound disputes at their exact stage. */
function pauseTask(ctx: SharedRunCtx, task: Task, wrap: boolean): void {
  const row = ctx.store.getTask(task.id, ctx.taskSet);
  if (!row || !['running', 'advising', 'verifying'].includes(row.status)) return;
  const pivot = pending(ctx.store, ctx.taskSet, 'pivot', task.id);
  let ref: string | undefined;
  if (wrap && !pivot && row.status !== 'advising') {
    ctx.paths.pilot?.assertCurrent();
    if (row.branch && row.branch !== currentBranch(ctx.paths.root))
      throw new UsageError('Cannot checkpoint wrap-up after a branch change', 3);
    if (checkProtectedDrift(ctx, task.id).drifted) return;
    ref = createCheckpoint(ctx.paths.root, task.id, 'wrap-up', {
      workspaceId: ctx.paths.pilot?.row.id, preserveHeadFor: ctx.protectedPaths,
    })?.ref;
    if (!ref) throw new UsageError('Cannot save wrap-up checkpoint for ' + task.id, 3);
    addEvent(ctx, { type: 'status', taskId: task.id, message: 'Saved unfinished work at ' + ref });
  }
  ctx.store.transaction(() => {
    for (const t of [row, ...pendingSubtasks(ctx, task.id)]) {
      if (!['running', 'advising', 'verifying'].includes(t.status)) continue;
      ctx.store.updateTask(t.id, ctx.taskSet, {
        status: 'pending',
        ...(!pivot && (wrap || ctx.control.forceStopRequested) ? { verification_state: 'unverified', verified_tree_sha: null } : {}),
        ...(ref && t.id === task.id ? { checkpoint_ref: ref } : {}),
      });
    }
  });
}

async function executeTask(ctx: SharedRunCtx, task: Task, opts: RunTaskOptions): Promise<TaskOutcome> {
  ctx.paths.pilot?.assertCurrent();
  let row = ctx.store.getTask(task.id, ctx.taskSet)!;
  if (row.status === 'done' || row.status === 'accepted') return { kind: 'done' };
  if ((row.status === 'blocked' || row.status === 'failed') && !ctx.flags.retry) {
    return { kind: row.status === 'blocked' ? 'blocked' : 'failed', summary: row.summary ?? undefined };
  }

  let unfinishedPost = pending(ctx.store, ctx.taskSet, 'advisor_post', task.id);
  if (
    unfinishedPost &&
    (!ctx.config.advisor.enabled ||
      !ctx.config.advisor.postReview ||
      row.status !== 'reviewing' ||
      pendingSubtasks(ctx, task.id).length)
  )
    return {
      kind: 'halted',
      halt: {
        category: 'review_unavailable',
        reason: 'Pending post-review requires reconciliation ' + unfinishedPost.id,
      },
    };
  const resumeReview = row.status === 'reviewing' && !pendingSubtasks(ctx, task.id).length;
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
  const unfinishedPivot = pending(ctx.store, ctx.taskSet, 'pivot', task.id);
  let subtasksCreated = 0;
  if (unfinishedPivot) {
    if (
      !row.pre_task_ref ||
      (ctx.protectedPaths.length && !parsePersistedSnapshot(row.pre_protected_snapshot_json))
    ) {
      return {
        kind: 'halted',
        halt: { category: 'git', reason: 'Missing original pivot recovery baseline', taskId: task.id },
      };
    }
    if (checkProtectedDrift(ctx, task.id).drifted) return protectedBlock(ctx, task.id);
    const change = await decidePivot(
      ctx,
      task,
      taskBody(ctx, task),
      JSON.parse(unfinishedPivot.original).proposal,
      true,
    );
    if (change.outcome) return change.outcome;
    subtasksCreated = change.created;
  }
  // Never promote a partial worktree to the rollback baseline on resume.
  // Ref checkpoints and continue-on-block runs already isolated their failed edits.
  const retryInPlace = wasHeld && ctx.flags.retry && ctx.config.git.checkpointMode === 'commit'
    && ctx.config.execution.onBlocked === 'stop';
  const pausedWork = (row.status === 'pending' || retryInPlace) && !!row.pre_task_ref && !!row.base_sha;
  const preTaskRef =
    resumeReview || unfinishedPivot || pausedWork
      ? row.pre_task_ref
      : createCheckpoint(ctx.paths.root, task.id, 'pre', {
          workspaceId: ctx.paths.pilot?.row.id,
          captureIndex: true,
          ...(ctx.protectedPaths.length ? { preserveHeadFor: ctx.protectedPaths } : {}),
        })?.ref;
  if (!preTaskRef)
    return {
      kind: 'halted',
      halt: { category: 'git', reason: 'Could not establish a safe recovery baseline', taskId: task.id },
    };

  const persistedProtected = unfinishedPivot || pausedWork
    ? row.pre_protected_snapshot_json
    : ctx.protectedPaths.length
    ? resumeReview && row.pre_protected_snapshot_json
      ? row.pre_protected_snapshot_json
      : JSON.stringify(snapshotProtectedDocs(ctx.paths.root, ctx.protectedPaths))
    : null;

  if (resumeReview) {
    ctx.store.updateTask(task.id, ctx.taskSet, {
      base_sha: baseSha,
      branch: expectedBranch,
      pre_task_ref: preTaskRef,
      ...(persistedProtected ? { pre_protected_snapshot_json: persistedProtected } : {}),
    });
    row = ctx.store.getTask(task.id, ctx.taskSet)!;
    addEvent(ctx, { taskId: task.id, type: 'status', message: `task ${task.id} resuming interrupted Advisor review` });
  } else {
    ctx.store.updateTask(task.id, ctx.taskSet, {
      status: 'running',
      base_sha: baseSha,
      branch: expectedBranch,
      pre_task_ref: preTaskRef,
      ...(persistedProtected ? { pre_protected_snapshot_json: persistedProtected } : {}),
      checkpoint_ref: null,
      approved_tree_sha: null,
      finalizing_tree_sha: null,
      finalizing_non_protected_tree_sha: null,
      ...(wasHeld && ctx.flags.retry ? { attempts: 0 } : {}),
    });
    if (wasHeld && ctx.flags.retry) {
      for (const child of pendingSubtasks(ctx, task.id)) {
        if (child.status === 'failed' || child.status === 'blocked') {
          ctx.store.updateTask(child.id, ctx.taskSet, { attempts: 0 });
        }
      }
    }
    row = ctx.store.getTask(task.id, ctx.taskSet)!;
    addEvent(ctx, { taskId: task.id, type: 'status', message: `task ${task.id} started (${task.title})` });
  }

  let body = taskBody(ctx, task);
  const handoff = ctx.modeScope==='goals' ? readHandoff(ctx.store,row) : undefined;
  const draft = handoff?.selected.specMarkdown ?? body;
  const contractSteering=handoff ? [...handoff.steering,
    ...ctx.store.pendingSteering(ctx.taskSet).filter(s=>!handoff.steering.some(h=>h.id===s.id) &&
      (s.task_id===task.id||s.task_id==='__global__'||row.goalIds.includes(s.task_id)))
      .map(({id,task_id,note,duration})=>({id,task_id,note,duration}))] : [];
  const contract=handoff && controllerContract({...handoff,steering:contractSteering});
  const runner = makeRunner(ctx);
  const journalFor=(id:string)=>({
    store:ctx.store,
    basis:JSON.stringify([ctx.taskSet,id,row.created_at,baseSha,row.planning_goals_sha256,
      row.planning_design_sha256,ctx.cli,worktreeRevision(ctx.paths.root,ctx.exclude)?.tree,
      ctx.store.pendingSteering(ctx.taskSet).map(s=>s.id)]),
    report:(round:number,n:number)=>liveProgress.get(ctx.paths)?.review(id,'Proposal',n?'changes requested':'clear',n,round)
  });
  const preMode = resolveEffectivePreReviewMode(ctx.config, ctx.modeScope, opts.preReviewMode);

  // Advisor pre-execution review (skipped when resuming post-review or preReviewMode === 'off').
  const highRisk=ctx.modeScope==='goals' && (row.origin!=='goal_gap' || row.assigned_role==='escalation' || row.goalIds.length>1);
  if (!resumeReview && preMode !== 'off' && (ctx.config.advisor.granularity === 'task'||highRisk) && !row.implementation_plan) {
    const preReviewCeiling = checkRunCeilings(ctx, task.id);
    if (preReviewCeiling) return { kind: 'halted', halt: preReviewCeiling };
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'advising' });
    const contextPack = buildContextPack({modeScope:ctx.modeScope,criteria:row.goalIds,separateContract:!!contract,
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
      journal:journalFor(task.id),
          manifest:[document('task',body),...sourceEvidence(ctx.paths.root,baseSha,body.match(/[\w./-]+\.[a-zA-Z0-9]{1,8}/g)??[])],
      config: ctx.config,
      runSession: runner,
      taskId: task.id,
      taskSpec: handoff ? contract! + '\nAdvisory planning data: ' +
        JSON.stringify({checks:opts.suggestedChecks,approach:handoff.selected.approach,
          hypothesis:handoff.selected.hypothesis,disproof:handoff.selected.disproof}) +
        (preMode==='full'?'\nInitial proposal:\n'+draft:'') : body || `${task.id} — ${task.title}`,
      contextPack,
      goal: ctx.goal,
      mode: preMode,
      ...(preMode === 'advisor_only' ? { initialDraft: draft || `${task.id} — ${task.title}` } : {}),
      evaluateTaskSelection: ctx.modeScope === 'goals',
      ...(opts.selectionContext ? { selectionContext: opts.selectionContext } : {}),
    });
    if (pre.history.some((h) => !h.ok)) {
      return { kind: 'halted', halt: { category: pre.haltCategory ?? 'advisor_unavailable', reason: pre.advisorFeedback || 'Advisor pre-review session unavailable', taskId: task.id } };
    }
    if (!pre.approved) {
      if (ctx.config.advisor.onPreExhausted === 'block') {
        ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: `Advisor pre-review exhausted after ${pre.rounds} round(s): ${squash(pre.advisorFeedback, 300)}` });
        addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: advisor pre-review exhausted (onPreExhausted=block)` });
        if(ctx.modeScope==='goals')return {kind:'paused',review:{gate:'Proposal',task:task.id,detail:pre.advisorFeedback},summary:'Human review needed for '+task.id+' proposal. Inspect findings, steer and resume with --retry.'};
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
        summary: `Pre-review APPROVED (${preMode}, ${pre.rounds} round${pre.rounds === 1 ? '' : 's'})`,
        rationale: pre.plan ? squash(pre.plan, 500) : 'plan approved by advisor',
        affectedTasks: [task.id],
      });
      addEvent(ctx, { taskId: task.id, type: 'advisor', message: `Advisor pre-review APPROVED (${preMode}, ${pre.rounds} round${pre.rounds === 1 ? '' : 's'})` });
    }
    await slackNotify(ctx, 'advisorReview', `Advisor pre-review ${pre.approved ? 'APPROVED' : 'EXHAUSTED'}: ${task.id}`, [pre.advisorFeedback || pre.plan], task.id);
  }

  row = ctx.store.getTask(task.id, ctx.taskSet)!;
  const approved = handoff && row.implementation_plan ? executionPlan(row.implementation_plan) : undefined;
  if(handoff && approved !== undefined){
    if(!approved)throw new UsageError('Empty reviewed plan for '+task.id,4);
    body=contract!;
    ctx.taskBodies.set(task.id,body+'\n\nApproved plan:\n'+approved);
  }
  if(contract && !approved)body=draft+'\n\n'+contract;
  const repairBudget = { remaining: ctx.config.verify.repairAttempts };
  let sessionCount = 0;
  let capacity=taskCapacity(ctx.config,row.post_rejections);
  const reserve = () => {
    if (sessionCount >= capacity.sessions) {
      throw new RunCeilingError('maxSessionsPerTask exhausted before writable session', task.id);
    }
    sessionCount++;
  };
  let readyForReview = false;
  let canAdvance = false;
  let profilesDeferred = false;
  let lastVerifySummary = '';
  let lastGateSummary = '';
  const taskStartedAt = Date.now();
  let flexWaitMs = 0;
  let flexEpisodeWaitMs = 0;
  let variantOverride: string | undefined;
  let resumingReview = resumeReview;

  for (;;) {
    readyForReview = false;
    // Resume only on entry. A later repair has its own fresh verification.
    const enteringReview = resumingReview;
    if (enteringReview) {
      readyForReview = true;
      resumingReview = false;
    }
    while (!readyForReview && sessionCount < capacity.sessions) {
      if (ctx.config.limits.maxMinutesPerTask > 0) {
        const elapsedMs = Date.now() - taskStartedAt - flexWaitMs;
        if (elapsedMs > ctx.config.limits.maxMinutesPerTask * 60_000) {
          ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: `maxMinutesPerTask (${ctx.config.limits.maxMinutesPerTask}) exceeded` });
          addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: maxMinutesPerTask exceeded (flex wait excluded)` });
          return { kind: 'blocked', summary: 'maxMinutesPerTask exceeded' };
        }
      }
      if (quitAtBoundary(ctx, 0)) return { kind: 'paused' };
      const runCeiling = checkRunCeilings(ctx, task.id);
      if (runCeiling) {
        return { kind: 'halted', halt: runCeiling };
      }
      if (ctx.config.limits.maxCostUsdPerTask > 0) {
        const sessions = ctx.store.listSessions({ taskSet: ctx.taskSet, taskId: task.id });
        const cost = sessions.reduce((sum, s) => sum + Number(s.cost_usd ?? 0), 0);
        if (cost >= ctx.config.limits.maxCostUsdPerTask) {
          ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: `per-task cost ceiling reached ($${cost.toFixed(4)})` });
          return { kind: 'blocked', summary: 'maxCostUsdPerTask reached' };
        }
      }

      const freshTaskRow = ctx.store.getTask(task.id, ctx.taskSet)!;
      if (freshTaskRow.status === 'reviewing' && !pendingSubtasks(ctx, task.id).length) { readyForReview = true; break; }
      let selection = selectReadySubtasks(ctx, task.id);
      if (!selection.pending.length && ['done', 'accepted'].includes(freshTaskRow.status)) { readyForReview = true; break; }

      const contextPack = buildContextPack({modeScope:ctx.modeScope,criteria:row.goalIds,separateContract:!!contract,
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
        const parentPlan = approved ?? freshTaskRow.implementation_plan ?? undefined;
        const subtaskPlans = selection.pending
          .filter((s) => s.implementation_plan)
          .map((s) => ({ id: s.id, plan: s.implementation_plan! }));
        const startPrompt = buildStartBoundaryPrompt({
          taskId: task.id,
          taskTitle: task.title,
          taskSpec: body || `${task.id} — ${task.title}`,
          contextPack,
          goal: ctx.goal,
          remainingSlices: capacity.sessions - sessionCount,
          allowedRoles: ['workhorse', 'art', 'escalation'],
          pendingSubtasks: selection.pending.map((s) => s.id),
          nextSubtask: selection.ready[0],
          ...(parentPlan ? { approvedPlan: parentPlan } : {}),
          ...(subtaskPlans.length ? { subtaskPlans } : {}),
          readOnlyEvidenceMode: evidenceMode(ctx.config, managerRole, ctx),
        });
        const boundaryRes = await runControl(runner, { kind: 'ralph_start', role: managerRole, prompt: startPrompt, taskId: task.id, timeoutMin: ctx.config.advisor.timeoutMin }, text => {
          parseBoundaryResponse(text, { phase: 'start', parentTaskId: task.id });
          return undefined;
        });
        if (!boundaryRes.ok) {
          return { kind: 'halted', halt: { category: boundaryRes.haltCategory ?? 'ralph_unavailable', reason: `Ralph start boundary unavailable: ${boundaryRes.error ?? 'session failed'}`, taskId: task.id } };
        }
        boundary = parseBoundaryResponse(boundaryRes.text, { parentTaskId: task.id });
        if (boundary.recommendedRole && !freshTaskRow.human_override_json && freshTaskRow.assigned_role !== 'escalation') {
          ctx.store.updateTask(task.id, ctx.taskSet, { assigned_role: boundary.recommendedRole });
        }
        if (boundary.subtasks.length && !ctx.config.ralph.allowSubtasks) {
          const summary = 'Ralph Start requested subtasks but allowSubtasks is disabled';
          ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
          return { kind: 'blocked', summary };
        }
        if (boundary.subtasks.length) {
          // Start may repeat the same explicit IDs on a later slice.
          const proposed = boundary.subtasks.filter(st => {
            const prior = st.id && ctx.store.getTask(st.id, ctx.taskSet);
            return !prior || prior.parent_id !== task.id || prior.title !== st.title;
          });
          const created = createBoundarySubtasks(ctx, task.id, proposed, freshTaskRow.post_rejections);
          if (proposed.length && !created.length) {
            const summary = 'Unresolved Ralph Start subtask proposal. Reconcile dependencies or limits.';
            ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
            return { kind: 'blocked', summary };
          }
          subtasksCreated += created.length;
          if (created.length) addEvent(ctx, { taskId: task.id, type: 'status', message: `Ralph start boundary created subtasks: ${created.join(', ')}` });
        }
        selection = selectReadySubtasks(ctx, task.id);
        if (boundary.sliceComplete && !selection.pending.length && sessionCount > 0 && canAdvance) {
          ctx.store.updateTask(task.id, ctx.taskSet, { status: 'reviewing' });
          readyForReview = true;
          break;
        }
      }

      if (quitAtBoundary(ctx, 0)) return { kind: 'paused' };
      if (selection.pending.length && !selection.ready.length) {
        const detail = selection.waiting.map((w) => `${w.id} waits on ${w.unmet.join(', ')}`).join('; ');
        const summary = `subtask dependency deadlock: ${detail}`;
        ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
        addEvent(ctx, { taskId: task.id, type: 'error', level: 'error', message: `task ${task.id} blocked: ${summary}` });
        return { kind: 'blocked', summary };
      }

      const activeParent = ctx.store.getTask(task.id, ctx.taskSet)!;
      const item = selection.ready[0] ?? activeParent;
      if (!item.human_override_json && activeParent.assigned_role === 'escalation' && item.assigned_role !== 'escalation') {
        item.assigned_role = 'escalation';
        ctx.store.updateTask(item.id, ctx.taskSet, { assigned_role: 'escalation' });
      }
      const parentPlan = approved ?? freshTaskRow.implementation_plan ?? undefined;
      if (preMode !== 'off' && ctx.config.advisor.granularity === 'subtask' && item.id !== task.id && !item.implementation_plan) {
        const pre = await runAdvisorPreReview({
          journal:journalFor(item.id),
          manifest:[document('task',body),...sourceEvidence(ctx.paths.root,baseSha,body.match(/[\w./-]+\.[a-zA-Z0-9]{1,8}/g)??[])],
          config: ctx.config,
          runSession: runner,
          taskId: item.id,
          taskSpec: `${item.title}\n\nParent task:\n${body}${parentPlan ? `\n\nApproved parent implementation plan:\n${parentPlan}` : ''}`,
          contextPack,
          goal: ctx.goal,
        });
        if (pre.history.some((h) => !h.ok)) {
          return { kind: 'halted', halt: { category: pre.haltCategory ?? 'advisor_unavailable', reason: pre.advisorFeedback || 'Advisor subtask pre-review unavailable', taskId: item.id } };
        }
        if (!pre.approved && ctx.config.advisor.onPreExhausted === 'block') {
          ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary: 'Advisor subtask pre-review exhausted' });
          if(ctx.modeScope==='goals')return {kind:'paused',review:{gate:'Proposal',task:item.id,detail:pre.advisorFeedback},summary:'Human review needed for '+item.id+' proposal. Inspect and steer before resuming.'};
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

      if (quitAtBoundary(ctx, 0)) return { kind: 'paused' };
      const preExecCeiling = checkRunCeilings(ctx, task.id);
      if (preExecCeiling) return { kind: 'halted', halt: preExecCeiling };

      ctx.store.updateTask(item.id, ctx.taskSet, { status: 'running' });
      liveProgress.get(ctx.paths)?.milestone(item.id, 'Working');
      const steering = [...ctx.store.pendingSteering(ctx.taskSet,task.id),
        ...(ctx.modeScope==='roadmap'?ctx.store.pendingSteering(ctx.taskSet,'__global__'):[])];
      const steeringText = steering.filter(s=>!contractSteering.some(h=>h.id===s.id))
        .map((s) => `${s.author ? `${s.author}: ` : ''}${s.note}`).join('\n');
      const itemPlan = item.id === task.id ? undefined : (ctx.store.getTask(item.id, ctx.taskSet)?.implementation_plan ?? undefined);
      const hasSibling = selection.pending.some(child => child.id !== item.id);
      const childCheck = ctx.modeScope === 'goals' && !ctx.paths.pilot && item.id !== task.id &&
        hasSibling && opts.verifyPlan?.intermediate;
      const extraHints: string[] = [];
      if (item.id !== task.id) {
        extraHints.push(`The assigned subtask is ${item.id} — ${item.title}. Stay within its scope even if the brief mentions later work. Report done when this subtask is complete, including when you verified existing work. Use continue only if this same subtask needs another session.`);
      }
      if (ctx.protectedPaths.length) {
        extraHints.push(`Do NOT modify protected human-authored planning documents: ${ctx.protectedPaths.join(', ')}.`);
      }
      if (opts.suggestedChecks?.length && (!approved || approved===draft.trimEnd())) {
        extraHints.push(`Suggested checks to run inside your session:\n${opts.suggestedChecks.map((c) => `- ${c}`).join('\n')}`);
      }
      const executionSpec = resolveSession(ctx.config, {
        task, env: ctx.env, kind: 'execution',
        cli: { ...ctx.cli, ...(variantOverride ? { variant: variantOverride } : {}) },
        assignedRole: item.assigned_role ?? boundary.recommendedRole ?? row.assigned_role ?? undefined,
      }).spec;
      const executionPrompt = [
        buildExecutionPrompt({
          taskId: task.id,
          taskTitle: task.title,
          taskSpec: body || `${task.id} — ${task.title}`,
          contextPack,
          brief: boundary.brief ?? boundary.slice ?? '',
          role: executionSpec.role ?? 'workhorse',
          goal: ctx.goal,
          steering: steeringText,
          subtask: item.id === task.id ? undefined : `${item.id} — ${item.title}`,
          ...(parentPlan ? { approvedPlan: parentPlan } : {}),
          ...(itemPlan ? { subtaskPlan: itemPlan } : {}),
        }),
        ...(ctx.modeScope === 'goals' && opts.verifyPlan?.all.length ? [
          (childCheck ? 'Controller check for this completed intermediate child: ' + JSON.stringify(childCheck.command) +
            '. Baseline applies to continuations and blocked results. ' : '') +
          'Controller verification at task completion (baseline then profiles): ' +
          JSON.stringify(opts.verifyPlan.all.map(s => s.command)) +
          '. Run focused checks now. Leave these suites to the controller unless project instructions or the task explicitly require you to run them. Report pending checks honestly.'
        ] : []),
        ...extraHints,
      ].join('\n\n');

      let exec: ExecutionResult;
      try {
        exec = await runExecutionWithTimeoutCheck(
          ctx,
          task,
          row,
          item,
          (item.assigned_role ?? boundary.recommendedRole) as ModelRoleName | undefined,
          executionPrompt,
          { variantOverride, reserve },
        );
      } catch (e) {
        if (e instanceof RunCeilingError) {
          return { kind: 'halted', halt: { category: 'budget', reason: e.message, taskId: item.id } };
        }
        throw e;
      }
      consumeSteeringForPack(ctx.store,steering.map(s=>s.id));
      if (ctx.control.forceStopRequested) return { kind: 'paused' };
      addEvent(ctx, { taskId: item.id, sessionId: exec.sessionId, type: 'status', message: `execution session ${exec.sessionId} finished: ${exec.reportedStatus}${exec.costUsd !== undefined ? ` ($${exec.costUsd.toFixed(4)})` : ''}` });

      // Mid-task protected-document mutation guard (before nudge/verify/commit).
      const driftAfterExec = checkProtectedDrift(ctx, task.id);
      if (driftAfterExec.drifted) {
        return { kind: 'blocked', summary: `protected_docs_modified: ${driftAfterExec.files.join(', ')}`, protectedDrift: true };
      }

      if (!exec.blockedReason && exec.outcome.result.ok && !parseResultBlock(exec.text) && ctx.config.execution.nudgeOnMissingResult) {
        addEvent(ctx, { taskId: item.id, sessionId: exec.sessionId, type: 'warning', level: 'warning', message: `session ${exec.sessionId} ended without SYMPHONY_RESULT; sending one nudge session` });
        const nudgePrompt = `${executionPrompt}\n\n## Nudge: missing result block\nYour previous turn ended cleanly but without the required SYMPHONY_RESULT block. Close out now: finish only cheap remaining work, summarize what landed, and end with:\nSYMPHONY_RESULT\nstatus: <done|continue|blocked|failed>\nsummary: <one line>\nEND_SYMPHONY_RESULT`;
        let nudged: ExecutionResult;
        try {
          nudged = await runExecutionWithTimeoutCheck(
            ctx,
            task,
            row,
            item,
            (item.assigned_role ?? boundary.recommendedRole) as ModelRoleName | undefined,
            nudgePrompt,
            { kind: 'nudge', reserve, variantOverride, timeoutMin: ctx.config.limits.nudgeTimeoutMin },
          );
        } catch (e) {
          if (e instanceof RunCeilingError) {
            return { kind: 'halted', halt: { category: 'budget', reason: e.message, taskId: item.id } };
          }
          throw e;
        }
        exec = nudged;
        addEvent(ctx, { taskId: item.id, sessionId: exec.sessionId, type: 'status', message: `nudge session ${exec.sessionId} finished: ${exec.reportedStatus}` });
        const driftAfterNudge = checkProtectedDrift(ctx, task.id);
        if (driftAfterNudge.drifted) {
          return { kind: 'blocked', summary: `protected_docs_modified: ${driftAfterNudge.files.join(', ')}`, protectedDrift: true };
        }
      }

      if (exec.blockedReason) {
        if (item.id !== task.id) ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: exec.blockedReason });
        ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary: exec.blockedReason });
        addEvent(ctx, { taskId: item.id, type: 'blocked', level: 'error', message: `task ${item.id} blocked: ${exec.blockedReason}` });
        return { kind: 'blocked', summary: exec.blockedReason };
      }

      let effectiveStatus = exec.reportedStatus;
      let verifySummary = '';
      let gateSummary = '';
      let verified: Awaited<ReturnType<typeof verifyAndGate>> | undefined;
      canAdvance = false;
      if (exec.outcome.result.ok || effectiveStatus === 'continue' || effectiveStatus === 'blocked') {
        flexEpisodeWaitMs = 0;
        if (exec.outcome.result.ok) ctx.store.updateTask(item.id, ctx.taskSet, { transient_retries: 0 });
        ctx.store.updateTask(item.id, ctx.taskSet, { status: 'verifying' });
        try {
          // The last ready child can still have dependents waiting on it.
          // Only a done result with no other outstanding work can satisfy the parent.
          profilesDeferred = ctx.modeScope === 'goals' && !!opts.verifyPlan?.profiles.length &&
            (effectiveStatus !== 'done' || hasSibling);
          verified = await verifyAndGate(ctx, task, item, exec.sessionId, baseSha, {
            intermediate: !!childCheck && effectiveStatus === 'done',
            variantOverride, verifyPlan: opts.verifyPlan, deferProfiles: profilesDeferred, repairBudget, reserve,
          });
        } catch (e) {
          if (e instanceof RepairBlocked) {
            ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: e.message });
            return { kind: 'blocked', summary: e.message };
          }
          if (e instanceof RepairDrift) return { kind: 'blocked', summary: e.message, protectedDrift: true };
          if (e instanceof RunCeilingError) {
            return { kind: 'halted', halt: { category: 'budget', reason: e.message, taskId: item.id } };
          }
          throw e;
        }
        canAdvance = verified.ok;
        if (effectiveStatus === 'continue') {
          if (verified.ok) ctx.store.updateTask(item.id, ctx.taskSet, { status: 'running' });
          else effectiveStatus = verified.blocked ? 'blocked' : 'failed';
        }
        verifySummary = verified.verifySummary;
        if (verifySummary) lastVerifySummary = verifySummary;
        gateSummary = verified.gateSummary;
        lastGateSummary = gateSummary;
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
        const spec = executionSpec;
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
            await waitForRetry(ctx, waitMs);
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

        if (classified.transient) {
          const tr = ctx.store.getTask(item.id, ctx.taskSet)?.transient_retries ?? 0;
          if (tr < ctx.config.retry.maxAttempts) {
            ctx.store.updateTask(item.id, ctx.taskSet, { transient_retries: tr + 1 });
            const delay = retryDelayMs(ctx.config.retry, tr + 1, classified.retryAfterSec);
            addEvent(ctx, { taskId: item.id, type: 'warning', level: 'warning', message: `transient ${classified.category} failure; retry ${tr + 1}/${ctx.config.retry.maxAttempts} in ${Math.round(delay / 1000)}s: ${squash(classified.message, 180)}` });
          if (delay > 0) await waitForRetry(ctx, delay);
            sessionCount = Math.max(0, sessionCount - 1);
            continue;
          }
        }
        effectiveStatus = 'failed';
      }

      const fp = progressFingerprint(ctx.paths.root, verified?.verifyOk ?? false, ctx.exclude);
      const stall = evaluateStall(item.last_fingerprint, item.stall_repeats, fp, ctx.config.ralph.stallDetection.maxRepeats);
      ctx.store.updateTask(item.id, ctx.taskSet, { last_fingerprint: fp, stall_repeats: stall.repeats });
      if (ctx.config.ralph.stallDetection.enabled && stall.stalled) {
        ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary: `stall detected: identical progress fingerprint repeated ${stall.repeats} time(s)` });
        addEvent(ctx, { taskId: item.id, type: 'blocked', level: 'error', message: `task ${item.id} blocked: deterministic anti-thrash stall detection triggered` });
        return { kind: 'blocked', summary: 'stall detected' };
      }

      // Only the worker's own successful control message can request this.
      // A controller-generated block or failed provider is never a disproof.
      const allowReassessment=reassessmentEnabled(ctx) && exec.reportedStatus==='blocked' &&
        exec.outcome.sawResult && !exec.outcome.sawError && !exec.outcome.stalled &&
        exec.outcome.exitCode===0 && !exec.outcome.signal && !exec.outcome.spawnError &&
        effectiveStatus==='blocked' && exec.providerResultOk && verified?.ok && verified.verifyOk &&
        !verified.blocked && !exec.timeoutKills && sessionCount<capacity.sessions &&
        (!ctx.config.limits.maxMinutesPerTask || Date.now()-taskStartedAt-flexWaitMs<ctx.config.limits.maxMinutesPerTask*60000);
      let producer:string|undefined;
      let finished: BoundaryResponse = { subtasks: [], notes: [], sliceComplete: false, raw: '' };
      if (ctx.config.ralph.enabled) {
        const preFinishCeiling = checkRunCeilings(ctx, task.id);
        if (preFinishCeiling) return { kind: 'halted', halt: preFinishCeiling };
        const diff = changedFilesSince(ctx.paths.root, baseSha, ctx.exclude).join('\n');
        const pendingAfter = pendingSubtasks(ctx, task.id).map((t) => t.id);
        const finishPrompt = buildFinishBoundaryPrompt({
          taskId: task.id,
          taskTitle: task.title,
          taskSpec: body || `${task.id} — ${task.title}`,
          goal: ctx.goal,
          contextPack,
          diff,
          summary: exec.summary,
          allowReassessment,
          verifyResult: verifySummary,
          gateEvidence: gateSummary,
          pendingTasks: pendingAfter,
          ...(parentPlan ? { approvedPlan: parentPlan } : {}),
          readOnlyEvidenceMode: evidenceMode(ctx.config, managerRole, ctx),
        });
        const finishRes = await runControl(runner, { kind: 'ralph_end', role: managerRole, prompt: finishPrompt, taskId: task.id, timeoutMin: ctx.config.advisor.timeoutMin }, text => {
          parseBoundaryResponse(text, { phase: 'end', parentTaskId: task.id });
          return undefined;
        });
        if (!finishRes.ok) {
          return { kind: 'halted', halt: { category: finishRes.haltCategory ?? 'ralph_unavailable', reason: `Ralph finish boundary unavailable: ${finishRes.error ?? 'session failed'}`, taskId: task.id } };
        }
        producer=finishRes.sessionId;
        finished = parseBoundaryResponse(finishRes.text, { parentTaskId: task.id });
      }
      for (const note of finished.notes) {
        ctx.store.addNote({
          taskSet: ctx.taskSet,
          taskId: item.id,
          sessionId: producer,workerSession:exec.sessionId,modeScope:ctx.modeScope,runId:ctx.runId,
          category: note.category,
          title: note.title,
          content: note.content,
          scopePaths: note.scopePaths ?? [],
          tags: note.tags ?? [],
          importance: note.importance ?? 2,
        });
      }
      if(allowReassessment && finished.reassessment){
        const ceiling=checkRunCeilings(ctx,task.id);
        if(ceiling)return {kind:'halted',halt:ceiling};
        if(ctx.config.limits.maxCostUsdPerTask>0){
          const spend=ctx.store.listSessions({taskSet:ctx.taskSet})
            .filter(s=>s.task_id===task.id || s.task_id?.startsWith(task.id+'.'))
            .reduce((n,s)=>n+Number(s.cost_usd??0),0);
          if(spend>=ctx.config.limits.maxCostUsdPerTask)
            return {kind:'halted',halt:{category:'budget',taskId:task.id,reason:'maxCostUsdPerTask reached before reassessment'}};
        }
        const receipt=verified?.sliceTree;
        if(receipt){
          try{
            prepareAttempt(ctx,task.id,item.id,finished.reassessment,receipt,exec.summary,body);
          }catch(error){
            const summary=String(error);
            for(const id of new Set([item.id,task.id]))ctx.store.updateTask(id,ctx.taskSet,{status:'blocked',summary});
            return {kind:'blocked',summary,review:{gate:'Reassessment',task:task.id,detail:exec.summary}};
          }
          return resumeAttempt(ctx,task.id,runner);
        }
      }
      if (finished.pivot) {
        const change = await decidePivot(ctx, task, body, finished.pivot, verified?.ok === true);
        if (change.outcome) return change.outcome;
        subtasksCreated += change.created;
      }

      const itemDone = effectiveStatus === 'done';
      const greenSlice = verified?.ok === true && (effectiveStatus === 'done' || effectiveStatus === 'continue');
      if (greenSlice) {
        const driftBeforeSlice = checkProtectedDrift(ctx, task.id);
        if (driftBeforeSlice.drifted) {
          return { kind: 'blocked', summary: `protected_docs_modified: ${driftBeforeSlice.files.join(', ')}`, protectedDrift: true };
        }
        const cp = checkpointSlice(ctx, task, item, sessionCount, itemDone, expectedBranch);
        if (cp.commit?.status === 'committed') {
          const baseline = createCheckpoint(ctx.paths.root, task.id, 'pre', {
            workspaceId: ctx.paths.pilot?.row.id,
            captureIndex: true,
            ...(ctx.protectedPaths.length ? { preserveHeadFor: ctx.protectedPaths } : {}),
          });
          if (!baseline) return { kind: 'halted', halt: { category: 'git', reason: 'Could not checkpoint committed slice', taskId: item.id } };
          ctx.store.updateTask(task.id, ctx.taskSet, { pre_task_ref: baseline.ref });
        }
        if (cp.commit?.status === 'failed') {
          return { kind: 'halted', halt: { category: 'git', reason: `slice commit failed: ${cp.commit.detail}`, taskId: item.id } };
        }
      }

      if (effectiveStatus === 'done' || (effectiveStatus === 'continue' && finished.sliceComplete && item.id === task.id && canAdvance)) {
        if (item.id !== task.id) {
          ctx.store.updateTask(item.id, ctx.taskSet, { status: 'done', summary: exec.summary });
          liveProgress.get(ctx.paths)?.milestone(item.id, 'Completed');
        }
        if (pendingSubtasks(ctx, task.id).length) {
          ctx.store.updateTask(task.id, ctx.taskSet, { status: 'running', summary: exec.summary });
          continue;
        }
        ctx.store.updateTask(task.id, ctx.taskSet, { status: 'reviewing', summary: exec.summary });
        readyForReview = true;
        break;
      }
      if (effectiveStatus === 'continue') continue;
      if (effectiveStatus === 'blocked') {
        const summary = verified?.reason ?? exec.summary ?? verifySummary ?? 'blocked';
        ctx.store.updateTask(item.id, ctx.taskSet, { status: 'blocked', summary });
        if (item.id !== task.id) ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
        addEvent(ctx, { taskId: item.id, type: 'blocked', level: 'error', message: `task ${item.id} reported blocked: ${squash(summary, 300)}` });
        return { kind: 'blocked', summary, ...(lastVerifySummary ? { verifySummary: lastVerifySummary } : {}) };
      }
      const attempts = (ctx.store.getTask(item.id, ctx.taskSet)?.attempts ?? 0) + 1;
      const failure = verified?.reason || (verified && !verified.ok ? verifySummary : exec.summary) || 'failed';
      ctx.store.updateTask(item.id, ctx.taskSet, { attempts, summary: failure });
      liveProgress.get(ctx.paths)?.milestone(item.id, 'Attempt failed · limit ' + ctx.config.halt.maxAttemptsPerTask);
      if (attempts >= ctx.config.halt.maxAttemptsPerTask) {
        const summary = failure;
        ctx.store.updateTask(item.id, ctx.taskSet, { status: 'failed', summary });
        if (item.id !== task.id) ctx.store.updateTask(task.id, ctx.taskSet, { status: 'failed', summary });
        addEvent(ctx, { taskId: item.id, type: 'error', level: 'error', message: `task ${item.id} failed after ${attempts} attempt(s): ${squash(summary, 300)}` });
        return { kind: 'failed', summary, ...(lastVerifySummary ? { verifySummary: lastVerifySummary } : {}) };
      }
    }

    if (quitAtBoundary(ctx, 0)) return { kind: 'paused' };
    if (!readyForReview) {
      ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: `maxSessionsPerTask (${capacity.sessions} available, ${capacity.held} reserved for post-review) reached without completion` });
      addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: maxSessionsPerTask reached` });
      return { kind: 'blocked', summary: 'maxSessionsPerTask reached' };
    }

    if (currentBranch(ctx.paths.root) !== expectedBranch) {
      const summary = `branch ownership changed from ${expectedBranch} to ${currentBranch(ctx.paths.root)} before review/finalization`;
      ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
      addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
      return { kind: 'blocked', summary };
    }

    const driftBeforeReview = checkProtectedDrift(ctx, task.id);
    if (driftBeforeReview.drifted) {
      return { kind: 'blocked', summary: `protected_docs_modified: ${driftBeforeReview.files.join(', ')}`, protectedDrift: true };
    }

    if (
      unfinishedPost &&
      enteringReview &&
      currentVerification(row, worktreeRevision(ctx.paths.root, ctx.exclude)?.tree)
    ) {
      canAdvance = true;
    } else if (unfinishedPost && enteringReview) {
      return {
        kind: 'halted',
        halt: { category: 'review_unavailable', reason: 'Stale post-review ' + unfinishedPost.id },
      };
    } else if (enteringReview || !canAdvance || profilesDeferred || (resumeReview && ctx.modeScope !== 'goals') ||
      (ctx.modeScope === 'goals' && opts.verifyPlan?.all.length &&
        !currentVerification(ctx.store.getTask(task.id, ctx.taskSet)!, worktreeRevision(ctx.paths.root, ctx.exclude)?.tree))) {
      const current = ctx.store.getTask(task.id, ctx.taskSet)!;
      ctx.store.updateTask(task.id, ctx.taskSet, { status: 'verifying' });
      let verified;
      try {
        verified = await verifyAndGate(ctx, task, current, undefined, baseSha, { variantOverride, verifyPlan: opts.verifyPlan, repairBudget, reserve });
      } catch (e) {
        if (e instanceof RepairBlocked) {
          ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary: e.message });
          return { kind: 'blocked', summary: e.message };
        }
        if (e instanceof RepairDrift) return { kind: 'blocked', summary: e.message, protectedDrift: true };
        if (e instanceof RunCeilingError) {
          return { kind: 'halted', halt: { category: 'budget', reason: e.message, taskId: task.id } };
        }
        throw e;
      }
      canAdvance = verified.ok;
      if (verified.verifySummary) lastVerifySummary = verified.verifySummary;
      lastGateSummary = verified.gateSummary;
      if (!verified.ok) {
        const status = verified.blocked ? 'blocked' : 'failed';
        const summary = verified.reason ?? (verified.verifySummary || 'deterministic verification failed');
        ctx.store.updateTask(task.id, ctx.taskSet, { status, summary });
        addEvent(ctx, { taskId: task.id, type: status === 'blocked' ? 'blocked' : 'error', level: 'error', message: `task ${task.id} ${status}: ${squash(summary, 300)}` });
        return { kind: status, summary, ...(lastVerifySummary ? { verifySummary: lastVerifySummary } : {}) };
      }
      ctx.store.updateTask(task.id, ctx.taskSet, { status: 'reviewing' });
    }
    if (!canAdvance) {
      const summary = 'task reached review without passing deterministic verification';
      ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
      addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
      return { kind: 'blocked', summary };
    }

    if (ctx.config.git.autoIgnoreUntracked) {
      const guard = guardGitignore(ctx.paths.root, { enabled: true, extra: ctx.config.git.extraIgnore });
      if (guard.added.length) ctx.log.warn(`auto-ignored ephemeral/secret files via .gitignore: ${guard.added.join(', ')}`);
    }
    if (ctx.config.git.checkpointMode === 'ref') {
      const cp = createCheckpoint(ctx.paths.root, task.id, `review-${stamp()}`, {
        workspaceId: ctx.paths.pilot?.row.id,
        ...(ctx.protectedPaths.length ? { preserveHeadFor: ctx.protectedPaths } : {}),
      });
      if (!cp) return { kind: 'halted', halt: { category: 'git', reason: 'Could not checkpoint candidate', taskId: task.id } };
      ctx.store.updateTask(task.id, ctx.taskSet, { checkpoint_ref: cp.ref });
    }
    if (ctx.config.advisor.enabled && ctx.config.advisor.postReview) {
      if (quitAtBoundary(ctx, 0)) return { kind: 'paused' };
      const prePostCeiling = checkRunCeilings(ctx, task.id);
      if (prePostCeiling) return { kind: 'halted', halt: prePostCeiling };
      const current = ctx.store.getTask(task.id, ctx.taskSet)!;
      const candidate = candidateTreeForReview(ctx.paths, ctx.config, task.id, current, ctx.protectedPaths);
      if (!candidate) {
        return { kind: 'halted', halt: { category: 'git', reason: 'could not compute candidate tree for advisor post-review', taskId: task.id } };
      }
      const evidence = prepareReviewDiff(ctx.paths.root, baseSha, candidate.tree, ctx.protectedPaths, 60_000,
        evidenceMode(ctx.config, ctx.config.advisor.advisorRole, ctx));
      if (!evidence.ok) {
        return { kind: 'halted', halt: { category: 'git', reason: evidence.error, taskId: task.id } };
      }
      const post: PostReviewResult = await runAdvisorPostReview({
        config: ctx.config,
        runSession: runner,
        taskId: task.id,
        taskSpec: body || `${task.id} — ${task.title}`,
        plan: approved ?? current.implementation_plan ?? '',
        diff: evidence.diff,
        candidateTree: candidate.tree,
        baseSha,
        challenge: {
          store: ctx.store,
          config: ctx.config,
          set: ctx.taskSet,
          subject: task.id,
          mode: ctx.modeScope,
          gate: 'advisor_post',
          inspection: evidence.partialPaths && !ctx.paths.pilot && !evidenceMode(ctx.config,ctx.config.advisor.authorRole,ctx)
            ? {root:ctx.paths.root,tree:candidate.tree,paths:evidence.partialPaths} : undefined,
          cli: ctx.cli,
          env: ctx.env,
          binding: () => ({
            baseSha,
            tree: candidate.tree,
            body,
            plan: current.implementation_plan,
            mode: ctx.modeScope,
            workspace: ctx.paths.pilot?.row.id,
            verification: ctx.store.getTask(task.id, ctx.taskSet)?.verification_state,
            verified: ctx.store.getTask(task.id, ctx.taskSet)?.verified_tree_sha,
            policy: ctx.config.verify,
            goals: current.planning_goals_sha256,
            design: current.planning_design_sha256,
          }),
          ineligible: current.verification_state !== 'passed',
          current: () =>
            !protectedChanges(ctx, task.id).files.length &&
            (ctx.protectedPaths.length
              ? commitTreeRevision(ctx.paths.root, ctx.protectedPaths)
              : worktreeRevision(ctx.paths.root)
            )?.tree === candidate.tree,
          manifest: () => [
            document('task', body),
            document('diff', evidence.diff),
            ...observations({
              store: ctx.store,
              set: ctx.taskSet,
              tree: current.verified_tree_sha ?? candidate.tree,
              scopes: [task.id, ...current.goalIds],
              goals: current.planning_goals_sha256 ?? undefined,
              design: current.planning_design_sha256 ?? undefined,
              pilot: ctx.paths.pilot,
            }),
          ],
          claims: (text) => actionable(text, ['NEEDS_CHANGES', 'PIVOT_NEEDED']),
          validate: (text) =>
            verdictOf(text, ['APPROVED', 'NEEDS_CHANGES', 'PIVOT_NEEDED', 'BLOCKED'])
              ? undefined
              : 'Invalid post review',
        },
        gateEvidence: [lastVerifySummary, lastGateSummary].filter(Boolean).join('\n'),
      });
      if (!post.ok) {
        if (checkProtectedDrift(ctx, task.id).drifted) return protectedBlock(ctx, task.id);
        return {
          kind: 'halted',
          halt: {
            category: post.haltCategory ?? 'advisor_unavailable',
            reason: `Advisor post-review unavailable: ${post.error ?? 'session failed'}`,
            taskId: task.id,
          },
        };
      }
      addEvent(ctx, {
        taskId: task.id,
        type: 'advisor',
        message: `Advisor post-review ${post.verdict ?? 'NO_VERDICT'}: ${squash(post.feedback, 240)}`,
      });
      await slackNotify(
        ctx,
        'advisorReview',
        `Advisor post-review ${post.verdict ?? 'NO_VERDICT'}: ${task.id}`,
        [post.feedback],
        task.id,
      );
      checkInterruption(ctx.signal);
      let blockers:string[]=[];
      try{blockers=actionable(post.raw,['NEEDS_CHANGES']).map(f=>f.findingId);}
      catch{/* An unstructured rejection never earns an extended budget. */}
      liveProgress.get(ctx.paths)?.review(task.id,'Post-review',post.verdict??'unavailable',blockers.length);
      if (post.verdict === 'APPROVED') {
        ctx.store.transaction(() => {
          post.revalidate?.();
          consume(ctx.store, post.decision);
          for(const preference of post.preferences??[]){
            ctx.store.addNote({taskSet:ctx.taskSet,taskId:task.id,modeScope:ctx.modeScope,runId:ctx.runId,
              category:'owner_review',title:preference.findingId,content:preference.reason,importance:1,
              candidate:candidate.tree,evidenceRef:'advisor_post/'+task.id+'/'+preference.findingId});
          }
          ctx.store.updateTask(task.id, ctx.taskSet, { approved_tree_sha: candidate.tree });
          ctx.store.addDecision({
            taskSet: ctx.taskSet,
            taskId: task.id,
            kind: 'advisor_verdict',
            summary: `Post-review APPROVED at tree ${candidate.tree.slice(0, 12)}`,
            rationale: squash(post.feedback, 500),
            affectedTasks: [task.id],
          });
        });
        const verifiedTree = verifyApprovedTree(
          ctx.store,
          ctx.paths,
          ctx.config,
          task.id,
          ctx.taskSet,
          ctx.protectedPaths,
        );
        if (!verifiedTree.ok) {
          ctx.store.updateTask(task.id, ctx.taskSet, {
            status: 'blocked',
            summary: 'Advisor approval invalidated: candidate tree drifted before final commit',
          });
          addEvent(ctx, {
            taskId: task.id,
            type: 'blocked',
            level: 'error',
            message: `task ${task.id} blocked: approved tree drifted before final commit`,
          });
          return { kind: 'blocked', summary: 'approved tree drifted' };
        }
        break;
      } else if (post.verdict === 'NEEDS_CHANGES' || post.verdict === 'PIVOT_NEEDED') {
        const rejected = ctx.store.transaction((): TaskOutcome | undefined => {
          post.revalidate?.();
          consume(ctx.store, post.decision);
          const rejections = (ctx.store.getTask(task.id, ctx.taskSet)?.post_rejections ?? 0) + 1;
          ctx.store.updateTask(task.id, ctx.taskSet, { post_rejections: rejections });
          if (post.verdict === 'PIVOT_NEEDED') {
            ctx.store.addDecision({
              taskSet: ctx.taskSet,
              taskId: task.id,
              kind: 'pivot',
              summary: 'Advisor post-review requested PIVOT_NEEDED',
              rationale: JSON.stringify({
                reason: post.feedback,
                rollback: row.pre_task_ref,
                priorPlan: row.implementation_plan,
                prerequisites: ctx.store.getTaskDependencies(ctx.taskSet, task.id),
                candidate: ctx.store.getTask(task.id, ctx.taskSet)?.verified_tree_sha,
              }),
              affectedTasks: [task.id],
            });
            const summary = 'Strategy rejected. ' + post.feedback;
            ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
            return { kind: ctx.modeScope === 'goals' ? 'pivot' : 'blocked', summary };
          }
          const prior=ctx.store.db.prepare("SELECT rationale FROM decisions WHERE task_set=? AND task_id=? AND kind='advisor_verdict' AND summary='Repair evidence' ORDER BY rowid DESC LIMIT 1")
            .get(ctx.taskSet,task.id);
          const before=prior?JSON.parse(String(prior.rationale)):undefined;
          const evidence={tree:candidate.tree,blockers,seen:[...(before?.seen??[]),candidate.tree]};
          ctx.store.addDecision({taskSet:ctx.taskSet,taskId:task.id,kind:'advisor_verdict',
            summary:'Repair evidence',rationale:JSON.stringify(evidence)});
          const shrinking=before && !before.seen.includes(candidate.tree) && blockers.length>0 &&
            blockers.length<before.blockers.length && blockers.every(id=>before.blockers.includes(id));
          const soft=ctx.config.advisor.postSoftLimit??2;
          const hard=ctx.config.advisor.maxPostRejections;
          const nextCapacity=taskCapacity(ctx.config,rejections);
          if (
            rejections <= hard && (rejections<=soft || shrinking) &&
            sessionCount < nextCapacity.sessions &&
            subtasksCreated < nextCapacity.subtasks
          ) {
            const rem = createBoundarySubtasks(ctx, task.id, [
              {
                title: `Remediation (post-review ${rejections}): ${squash(post.feedback, 100)}`,
                role: 'escalation',
              },
            ],rejections);
            if (rem.length) {
              capacity=nextCapacity;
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
              canAdvance = false;
              addEvent(ctx, {
                taskId: task.id,
                type: 'status',
                message: `Advisor post-review NEEDS_CHANGES: queued remediation subtask ${rem.join(', ')} · ${sessionCount}/${capacity.sessions} sessions used · ${capacity.held} reserved`,
              });
              return undefined;
            }
          }
          ctx.store.updateTask(task.id, ctx.taskSet, {
            status: 'blocked',
            summary: `Advisor post-review ${post.verdict}: ${squash(post.feedback, 300)}`,
          });
          addEvent(ctx, {
            taskId: task.id,
            type: 'blocked',
            level: 'error',
            message: `task ${task.id} blocked after post-review rejections (${rejections})`,
          });
          return ctx.modeScope==='goals'?{kind:'paused',review:{gate:'Post-review',task:task.id,tree:candidate.tree,detail:post.feedback,checks:lastVerifySummary},summary:'Human review needed for '+task.id+' after '+rejections+' rejections. Inspect evidence before --retry.'}
            : { kind: 'blocked', summary: post.feedback };
        });
        unfinishedPost = undefined;
        if (rejected) return rejected;
        continue;
      } else {
        ctx.store.transaction(() => {
          post.revalidate?.();
          consume(ctx.store, post.decision);
          ctx.store.updateTask(task.id, ctx.taskSet, {
            status: 'blocked',
            summary: `Advisor post-review ${post.verdict ?? 'BLOCKED'}: ${squash(post.feedback, 300)}`,
          });
          addEvent(ctx, {
            taskId: task.id,
            type: 'blocked',
            level: 'error',
            message: `task ${task.id} blocked by Advisor post-review`,
          });
        });
        return { kind: 'blocked', summary: post.feedback };
      }
    }
    break;
  }

  // Finish a completed review atomically, but honor an immediate interruption
  // before starting Git finalization.
  ctx.control.poll?.();
  checkInterruption(ctx.signal);
  // Finalize: strictly separate `commitTreeSha` (full tree preserving tracked protectedPaths)
  // from `nonProtectedTreeSha` (assessment/review/approval tree).
  if (currentBranch(ctx.paths.root) !== expectedBranch) {
    const summary = `branch ownership changed from ${expectedBranch} to ${currentBranch(ctx.paths.root)} before final commit`;
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
    addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
    return { kind: 'blocked', summary };
  }
  const driftBeforeFinal = checkProtectedDrift(ctx, task.id);
  if (driftBeforeFinal.drifted) {
    return { kind: 'blocked', summary: `protected_docs_modified: ${driftBeforeFinal.files.join(', ')}`, protectedDrift: true };
  }
  if (!canAdvance) {
    const summary = 'deterministic verification did not pass before finalization';
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', summary });
    addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
    return { kind: 'blocked', summary };
  }

  const currentRow = ctx.store.getTask(task.id, ctx.taskSet)!;
  let commitTreeSha = currentRow.approved_tree_sha ?? undefined;
  if (!commitTreeSha) {
    const candidate = candidateTreeForReview(ctx.paths, ctx.config, task.id, currentRow, ctx.protectedPaths);
    if (!candidate) {
      return { kind: 'halted', halt: { category: 'git', reason: 'could not compute candidate tree for finalization', taskId: task.id } };
    }
    commitTreeSha = candidate.tree;
  }
  const liveCommitTree = (ctx.protectedPaths.length
    ? commitTreeRevision(ctx.paths.root, ctx.protectedPaths)
    : worktreeRevision(ctx.paths.root))?.tree;
  if (!liveCommitTree || liveCommitTree !== commitTreeSha) {
    const summary = `candidate tree drifted before final commit (expected ${commitTreeSha.slice(0, 12)}, worktree ${(liveCommitTree ?? 'unknown').slice(0, 12)})`;
    ctx.store.updateTask(task.id, ctx.taskSet, { approved_tree_sha: null, status: 'blocked', summary });
    addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
    return { kind: 'blocked', summary };
  }
  if (ctx.config.git.checkpointMode === 'ref' && currentRow.checkpoint_ref) {
    const refTree = git(ctx.paths.root, ['rev-parse', '--verify', `${currentRow.checkpoint_ref}^{tree}`]);
    if (refTree.code !== 0 || refTree.stdout !== commitTreeSha) {
      const summary = `checkpoint ref tree ${refTree.stdout.slice(0, 12) || '(missing)'} does not match reviewed tree ${commitTreeSha.slice(0, 12)}`;
      ctx.store.updateTask(task.id, ctx.taskSet, { approved_tree_sha: null, status: 'blocked', summary });
      addEvent(ctx, { taskId: task.id, type: 'blocked', level: 'error', message: `task ${task.id} blocked: ${summary}` });
      return { kind: 'blocked', summary };
    }
  }
  const nonProtectedTreeSha = worktreeRevision(ctx.paths.root, ctx.exclude)?.tree ?? commitTreeSha;

  if (ctx.modeScope === 'goals' && currentRow.verification_state === 'passed' && currentRow.verified_tree_sha !== nonProtectedTreeSha) {
    const summary = 'candidate changed since verification';
    ctx.store.updateTask(task.id, ctx.taskSet, { status: 'blocked', verification_state: 'unverified', verified_tree_sha: null, summary });
    return { kind: 'blocked', summary };
  }

  // Phase 1 of two-phase finalization: persist `finalizing_tree_sha` (commitTreeSha) BEFORE `commitExactTree`.
  ctx.store.updateTask(task.id, ctx.taskSet, {
    status: 'finalizing',
    finalizing_tree_sha: commitTreeSha,
    finalizing_non_protected_tree_sha: nonProtectedTreeSha,
  });

  const message = renderCommitMessage(ctx.config.git.commitMessageTemplate, task.id, task.title, 'done');
  const commit = commitExactTree(ctx.paths.root, commitTreeSha, message, {
    expectedBranch,
    beforeRef: ctx.paths.pilot ? sha => ctx.paths.pilot!.recordIntent(task.id, sha, commitTreeSha, nonProtectedTreeSha) : undefined,
    ...(ctx.protectedPaths.length ? { preserveIndexFor: ctx.protectedPaths, runId: ctx.runId } : {}),
  });
  if (commit.status === 'failed') {
    return { kind: 'halted', halt: { category: 'git', reason: `final commit failed: ${commit.detail}`, taskId: task.id } };
  }
  const headTree = git(ctx.paths.root, ['rev-parse', 'HEAD^{tree}']).stdout;
  if (headTree !== commitTreeSha) {
    return { kind: 'halted', halt: { category: 'git', reason: `final HEAD tree ${headTree.slice(0, 12)} does not match reviewed commit tree ${commitTreeSha.slice(0, 12)}`, taskId: task.id } };
  }
  // Handle `commitExactTree` returning `clean` (no new commit SHA) by resolving current `headSha`.
  const effectiveCommitSha = !ctx.paths.pilot && commit.status === 'committed' ? commit.sha : (headSha(ctx.paths.root) ?? null);

  // Phase 2: single atomic SQLite transaction marking task done AND invoking review scheduling hook.
  ctx.store.transaction(() => {
    ctx.paths.pilot?.finish(task.id, effectiveCommitSha!, commitTreeSha, nonProtectedTreeSha);
    ctx.store.updateTask(task.id, ctx.taskSet, {
      status: 'done',
      ...(effectiveCommitSha ? { final_commit_sha: effectiveCommitSha } : {}),
      final_commit_tree_sha: commitTreeSha,
      final_non_protected_tree_sha: nonProtectedTreeSha,
      finalizing_tree_sha: null,
      finalizing_non_protected_tree_sha: null,
      summary: currentRow.summary || 'done',
    });
    opts.onFinalizeInTx?.({
      effectiveCommitSha,
      commitTreeSha,
      nonProtectedTreeSha,
      baseSha,
    });
  });

  if (ctx.modeScope === 'roadmap') {
    try {
      if(patchRoadmapFile(ctx.paths.roadmap,task.id,'done')==='missing')throw new Error('Missing task');
    }catch(error){
      addEvent(ctx,{taskId:task.id,type:'warning',level:'warning',message:'Roadmap marker pending reconciliation. '+String(error)});
    }
  }
  addEvent(ctx, { taskId: task.id, type: 'status', message: `task ${task.id} done${effectiveCommitSha ? ` (${effectiveCommitSha})` : ''}` });
  return {
    kind: 'done',
    finalCommitSha: effectiveCommitSha,
    commitTreeSha,
    nonProtectedTreeSha,
    ...(lastVerifySummary ? { verifySummary: lastVerifySummary } : {}),
  };
}
