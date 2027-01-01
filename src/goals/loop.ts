import {taskCapacity} from '../config.js';
import {updateReviewCard} from './handoff.js';
import {checkReplan,parkedAttempts,pendingAttempt,ReassessmentHeld,recoveryReview,
  resumeAttempt,retireAttempt,supersedeTree} from './reassessment.js';
import {checkpointFocus,restoreCheckpoints,eligibleItems,type CheckpointState} from './checkpoint.js';
import {invalidateCheckpointRequest,invalidateGroupRequest,groupProof,calibrationGroups,requestGroup,calibrated,calibrationProof,requestCalibration,calibrationRules,calibrationKey,forCalibration} from './calibration.js';
import {existsSync} from 'node:fs';
import {inspectCaptures,standardCaptures} from '../captures.js';
import {itemDelta,readVerifiedItems,reviewedDelivery} from './progress.js';
import {liveProgress} from '../monitors/live-progress.js';
import {captureInputs} from '../media.js';
import {verifyAttempts} from '../pilot/snapshot.js';
import {digest} from '../pilot/evidence.js';
import {consume,pending as pendingDispute,StaleDecision} from '../advisor/adjudication.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { acceptanceExcludes } from '../acceptance.js';
import {
  atomicReplaceIndexPreserving,
  changedFilesSince,
  commitTreeRevision,
  createCheckpoint,
  currentBranch,
  EMPTY_TREE_SHA,
  git,
  headSha,
  nonProtectedDirtyFiles,
  resolveBaselineRef,
  restoreCheckpoint,
  worktreeRevision,
} from '../git.js';
import { buildRepoMap } from '../repomap.js';
import { buildContextPack } from '../ralph/context.js';
import {
  addEvent,
  checkLoopControlsAndBudgets,
  checkRunCeilings,
  evidenceMode,
  finalizeTaskOutcome,
  haltResult,
  makeRunner,
  newRunControl,
  quitAtBoundary,
  parsePersistedSnapshot,
  runTask,
  slackNotify,
  unionProtectedPaths,
  type LoopBudgetState,
  type RalphRunOptions,
  type RalphRunResult,
  type SharedRunCtx,
} from '../ralph/executor.js';
import type { GoalRow, ReviewPassRow, TaskRow } from '../store/index.js';
import type { Task } from '../tasks.js';
import { UsageError, atomicWriteSync, ensureDir, nowIso, squash, stamp } from '../util.js';
import { runCheck } from '../pilot/snapshot.js';
import { dueAudit, resumeStop } from '../pilot/stop.js';
import { buildDesignManifest, renderDesignContext, resolveEffectiveProtectedPaths, summarizeGoalChanges } from './design.js';
import { undispatched,discardSelection,steeringRevision,gateLedger, inputRevision, planningPolicy, readHandoff, saveHandoff, taskInput, type Ledger, type TaskHandoff } from './continuity.js';
import { actionKeys,buildGapAnalysisPrompt, runLiveGapAnalysis } from './gap.js';
import { loadGoalsDoc, type ParsedGoalsDoc } from './parser.js';
import { enqueuePostTaskReviewsInTx, executeReviewPass, openBlockingFindings, recoverTaskReviews } from './review.js';
import { decideStop, formatGoalCliFlags, recordPendingStop, runStopProtocol } from './stop.js';
import { resolveGoalVerifyPlan } from './verify.js';

export const GLOBAL_STEERING_KEY = '__global__';

function targetsGoal(key:string,goal:string){
  if(key.startsWith('gap/'))return (JSON.parse(key.slice(4))[1] as string[]).includes(goal);
  return key===goal || key.startsWith(goal+'/');
}

export interface ProgressVector {
  version?:1;
  ledger?:Ledger;
  repeat?:Record<string,number>;
  noProgress?:number;
  checkpoints?:CheckpointState[];
  checkpointAttempt?:string;
  checkpointPrerequisite?:boolean;
  progressHold?:{lastSteering:number};
  reviewFixes?:number;
  priorReviewFixes?:number;
  keys?:string[];
  policy?:string;
  captureHash?:string;
  verifiedItems?:string[];
  itemChanges?:ReturnType<typeof itemDelta>;
  delivery?:boolean;
  mustIds?: string[];
  goalStatusVector: string;
  goalStatusMap: Record<string, string>;
  mustMetCount: number;
  totalMetCount: number;
  mustRankSum: number;
  totalRankSum: number;
  openBlockingCount: number;
  openBlockingKeySetHash: string;
  passingGatesCount: number;
}

export interface ProgressEvaluation {
  improved: boolean;
  regressedGoals: Array<{ id: string; from: string; to: string }>;
  advancedGoals: Array<{ id: string; from: string; to: string }>;
  targetImproved: boolean;
  revisitedState: boolean;
  stateKey: string;
}

const GOAL_RANK: Record<string, number> = {
  blocked: 0,
  unmet: 1,
  deferred: 1,
  partial: 2,
  met: 3,
};

export function progressStateKey(v: Pick<ProgressVector, 'goalStatusVector' | 'openBlockingKeySetHash'>): string {
  return `${v.goalStatusVector}|${v.openBlockingKeySetHash}`;
}

export function computeProgressVector(
  activeGoals: GoalRow[],
  blockingKeys: string[],
  passingGatesCount: number,
): ProgressVector {
  const sortedGoals = [...activeGoals].sort((a, b) => a.id.localeCompare(b.id));
  const goalStatusMap: Record<string, string> = {};
  let mustMetCount = 0;
  let totalMetCount = 0;
  let mustRankSum = 0;
  let totalRankSum = 0;
  for (const g of sortedGoals) {
    goalStatusMap[g.id] = g.status;
    const rank = GOAL_RANK[g.status] ?? 1;
    totalRankSum += rank;
    if (g.priority === 'must') mustRankSum += rank;
    if (g.status === 'met') {
      totalMetCount += 1;
      if (g.priority === 'must') mustMetCount += 1;
    }
  }
  const goalStatusVector = sortedGoals.map((g) => `${g.id}:${g.status}`).join(',');
  const sortedKeys = [...new Set(blockingKeys)].sort();
  return {
    mustIds: sortedGoals.filter(g=>g.priority==='must').map(g=>g.id),
    goalStatusVector,
    goalStatusMap,
    mustMetCount,
    totalMetCount,
    mustRankSum,
    totalRankSum,
    openBlockingCount: sortedKeys.length,
    openBlockingKeySetHash: createHash('sha256').update(JSON.stringify(sortedKeys)).digest('hex'),
    passingGatesCount,
  };
}

/**
 * Evaluate progress between two assessments:
 * - Detects goal regressions separately so improvement in one goal never conceals regression in another.
 * - Rejects net regressions (must-goal drops or total rank drops) as non-progress.
 * - Rejects revisited `(goalStatusVector, openBlockingKeySetHash)` states so reclassification flip-flops
 *   cannot reset stagnation counters.
 */
export function evaluateProgress(
  prev: ProgressVector,
  next: ProgressVector,
  opts: { targetGoalIds?: string[]; visitedStates?: ReadonlySet<string> } = {},
): ProgressEvaluation {
  const regressedGoals: Array<{ id: string; from: string; to: string }> = [];
  const advancedGoals: Array<{ id: string; from: string; to: string }> = [];
  const allIds = new Set([...Object.keys(prev.goalStatusMap), ...Object.keys(next.goalStatusMap)]);
  for (const id of [...allIds].sort()) {
    if (!(id in next.goalStatusMap)) continue;
    const from = prev.goalStatusMap[id] ?? 'unmet';
    const to = next.goalStatusMap[id];
    const prevRank = GOAL_RANK[from] ?? 1;
    const nextRank = GOAL_RANK[to] ?? 1;
    if (nextRank < prevRank) regressedGoals.push({ id, from, to });
    else if (nextRank > prevRank) advancedGoals.push({ id, from, to });
  }

  const targetSet = new Set(opts.targetGoalIds ?? []);
  const targetImproved = advancedGoals.some((g) => targetSet.has(g.id));
  const stateKey = progressStateKey(next);
  const revisitedState = Boolean(opts.visitedStates?.has(stateKey));

  // Any drop in mandatory goal satisfaction/rank or net total rank is a regression, not progress.
  const mustRegressed = regressedGoals.some(g=>next.mustIds?.includes(g.id)) || next.mustMetCount < prev.mustMetCount || next.mustRankSum < prev.mustRankSum;
  const netRankDropped = next.totalRankSum < prev.totalRankSum;
  // Lateral swap (one goal improved while another regressed with zero net rank gain) is not progress
  // unless blocking findings or passing gates strictly improved without any mandatory regression.
  const lateralGoalSwap = regressedGoals.length > 0 && next.totalRankSum <= prev.totalRankSum && next.mustMetCount <= prev.mustMetCount;

  const hasNonGoalGain = !!next.ledger?.added.length || next.openBlockingCount < prev.openBlockingCount || next.passingGatesCount > prev.passingGatesCount;
  const hasNetGoalGain = !mustRegressed && !netRankDropped && !lateralGoalSwap && (
    next.mustMetCount > prev.mustMetCount
    || next.totalMetCount > prev.totalMetCount
    || next.totalRankSum > prev.totalRankSum
    || (advancedGoals.length > 0 && regressedGoals.length === 0)
  );

  // A repeated scorecard needs a new gate pass, verified item or independently reviewed delivery.
  const delivery = next.delivery || !!next.itemChanges?.added.length;
  const improved = !next.itemChanges?.lost.length && !mustRegressed && !netRankDropped && !next.ledger?.lost.length && (
    delivery || (revisitedState
      ? next.passingGatesCount > prev.passingGatesCount
      : (hasNetGoalGain || hasNonGoalGain))
  );

  return {
    improved,
    regressedGoals,
    advancedGoals,
    targetImproved,
    revisitedState,
    stateKey,
  };
}

/** True iff `next` strictly improved over `prev` without concealing regressions or flip-flopping. */
export function hasSemanticProgress(prev: ProgressVector, next: ProgressVector): boolean {
  return evaluateProgress(prev, next).improved;
}

function syncGoalsToStore(ctx: SharedRunCtx, doc: ParsedGoalsDoc, designSha256: string): { activeGoals: GoalRow[]; changeDiff?: string } {
  const prevAll = ctx.store.listGoals(ctx.taskSet, { includeSuperseded: true });
  const prevState = ctx.store.getGoalSetState(ctx.taskSet);
  const nextIds = new Set(doc.goals.map((g) => g.id));
  let changeDiff: string | undefined;

  if (prevState && (prevState.last_goals_sha256 && prevState.last_goals_sha256 !== doc.sha256 || prevState.last_design_sha256 && prevState.last_design_sha256 !== designSha256)) {
    changeDiff = summarizeGoalChanges(prevAll, doc);
    if (prevState.last_design_sha256 !== designSha256) changeDiff = 'Design manifest changed. ' + changeDiff;
  }

  ctx.store.transaction(() => {
    if (changeDiff !== undefined) {
      ctx.store.invalidateGoalAssessments(ctx.taskSet);
      addEvent(ctx, {
        type: 'goals_changed', level: 'warning',
        message: 'Requirements changed since last sync: ' + squash(changeDiff, 200),
      });
    }
    for (const g of doc.goals) {
      ctx.store.upsertGoal({
        id: g.id,
        taskSet: ctx.taskSet,
        priority: g.priority,
        tags: g.tags,
        title: g.title,
        description: g.description,
        acceptanceJson: g.acceptanceJson,
        sortOrder: g.sortOrder,
        contentHash: g.contentHash,
      });
    }
    for (const old of prevAll) {
      if (old.status !== 'superseded' && !nextIds.has(old.id)) {
        ctx.store.updateGoalStatus(old.id, ctx.taskSet, {
          status: 'superseded',
          evidenceSummary: old.evidence_summary,
          remainingSummary: 'removed from GOALS.md',
        });
      }
    }
    ctx.store.ensureGoalSetState(ctx.taskSet, headSha(ctx.paths.root) ?? EMPTY_TREE_SHA, {
      goalsSha256: doc.sha256,
      designSha256,
    });
  });

  return { activeGoals: ctx.store.listGoals(ctx.taskSet), changeDiff };
}

function buildDryRunGoalRows(ctx: SharedRunCtx, doc: ParsedGoalsDoc): GoalRow[] {
  const existingById = new Map(ctx.store.listGoals(ctx.taskSet, { includeSuperseded: true }).map((g) => [g.id, g]));
  const ts = nowIso();
  return doc.goals.map((g) => {
    const prev = existingById.get(g.id);
    return {
      id: g.id,
      task_set: ctx.taskSet,
      priority: g.priority,
      tags_json: JSON.stringify(g.tags),
      tags: g.tags,
      title: g.title,
      description: g.description,
      acceptance_json: g.acceptanceJson,
      sort_order: g.sortOrder,
      status: prev && prev.status !== 'superseded' ? prev.status : 'unmet',
      evidence_summary: prev?.evidence_summary ?? null,
      remaining_summary: prev?.remaining_summary ?? null,
      last_assessed_cycle: prev?.last_assessed_cycle ?? null,
      content_hash: g.contentHash,
      created_at: prev?.created_at ?? ts,
      updated_at: prev?.updated_at ?? ts,
    };
  });
}

function toDynamicTaskObject(row: TaskRow): Task {
  const num = Number(/^D(\d+)/i.exec(row.id)?.[1] ?? 0);
  return {
    id: row.id,
    num,
    title: row.title,
    phase: 'Goals',
    order: row.sort_order,
    meta: {},
  };
}

/**
 * Goal-Driven Execution Loop (`mode_scope = 'goals'`).
 * - Step 0a: Reconcile `finalizing` tasks (Git landed before DB finalization), `--replan` recovery,
 *   stale-plan invalidation when requirements drifted, or resume unfinished `D{nn}`.
 * - Step 0b: Execute all pending durable `review_passes` BEFORE planning another task.
 * - Step 0c: Optional Cycle 1 baseline verify.
 * - Loop: Live Gap Analysis -> Multi-Gate Stop Protocol OR Synthesize `D{nn}` -> shared `runTask`
 *   (with atomic 1-tx `done` + review enqueue) -> durable Code Review / Art Pass -> next Gap Analysis
 *   (including mandatory final Gap Assessment after task #maxCycles).
 */
export async function runGoalLoop(opts: RalphRunOptions): Promise<RalphRunResult> {
  updateReviewCard(opts);
  const result=await executeGoalLoop(opts);
  if(result.review)updateReviewCard(opts,result);
  return result;
}

async function executeGoalLoop(opts:RalphRunOptions):Promise<RalphRunResult>{
  const flags = opts.flags ?? {};
  const pilot = opts.paths.pilot;
  if(opts.config.goals.artPass.requiredModalities?.length && (!(pilot?.authorized && opts.config.execution.profile==='trusted_local' ||
    !pilot && opts.config.execution.profile==='standard' && opts.config.goals.artPass.captureManifest)||!opts.config.goals.artPass.enabled||opts.config.goals.artPass.cadence==='off'))
    throw new UsageError('Required media unassessed. Ratified runtime capture and independent review required.',4);
  if (pilot || opts.config.execution.profile !== 'standard' || opts.store.getRun(opts.runId)?.workspace_id) {
    if (!pilot || opts.config.execution.profile === 'standard' || opts.config.git.checkpointMode !== 'ref' ||
        pilot.row.id !== opts.store.getRun(opts.runId)?.workspace_id || pilot.row.task_set !== opts.taskSet ||
        pilot.paths !== opts.paths || flags.baseline !== undefined || flags.replan) {
      throw new UsageError('Missing or mismatched pilot workspace context');
    }
    pilot.assertCurrent();
    if(opts.config.execution.profile==='windows_appcontainer' && (!pilot.isolated || !pilot.authorized))
      throw new UsageError('Missing isolated workspace authorization',4);
    if (pilot.row.pending_task && !opts.store.getTask(pilot.row.pending_task, opts.taskSet)?.finalizing_tree_sha) {
      throw new UsageError('Incomplete pilot finalization intent');
    }
  }
  const computeProtectedPaths = (doc: ParsedGoalsDoc): string[] =>
    pilot?.protectedPaths ?? resolveEffectiveProtectedPaths(opts.paths, opts.config, opts.store, opts.taskSet, doc);

  let goalsDoc = loadGoalsDoc(opts.paths.goals, { maxBytes: opts.config.goals.maxGoalsBytes });
  let manifest = buildDesignManifest(opts.paths, opts.config, goalsDoc);
  let protectedPaths = computeProtectedPaths(goalsDoc);

  const ctx: SharedRunCtx = {
    ...opts,
    control: opts.control ?? newRunControl(),
    flags,
    modeScope: 'goals',
    goal: goalsDoc.intent || `Satisfy all mandatory goals in ${opts.paths.goals}`,
    taskBodies: new Map(),
    exclude: acceptanceExcludes(opts.paths, protectedPaths),
    protectedPaths,
  };

  // Validate and resolve explicit --baseline ref to an immutable SHA BEFORE any persistence.
  let initialBase: string;
  if (flags.baseline !== undefined) {
    const resolved = resolveBaselineRef(ctx.paths.root, flags.baseline);
    if (!resolved) {
      throw new UsageError(`--baseline "${flags.baseline}" is not a valid git commit or tree ref`, 4);
    }
    initialBase = resolved;
  } else {
    initialBase = pilot?.row.base_sha ?? (headSha(ctx.paths.root) || EMPTY_TREE_SHA);
  }

  const runner = makeRunner(ctx);
  const due = pilot?.authorized ? dueAudit(pilot) : undefined;
  const dispute = pendingDispute(ctx.store, ctx.taskSet, 'goal_stop_audit');
  let recoveredRejection: number | undefined;
  try {
    if (due || dispute) {
      const quit = quitAtBoundary(ctx, 0);
      if (quit) return quit;
      if (!ctx.config.goals.requireAdvisorStopApproval || (pilot && !due) || flags.replan || flags.dryRun)
        throw new UsageError('Pending stop audit requires unchanged approval policy and normal resume', 4);
      const saved = dispute && JSON.parse(dispute.original);
      const assessment = due?.assessment_id ?? Number(dispute?.subject);
      const audit = await decideStop(ctx, runner, assessment, due?.audit_prompt ?? saved.prompt, due?.digest);
      if (!audit.result.ok)
        return haltResult(
          ctx,
          {
            category: audit.result.haltCategory ?? 'advisor_unavailable',
            reason: audit.result.error ?? 'Required audit unavailable',
          },
          3,
          0,
        );
      if (audit.verdict === 'APPROVED') {
        if (pilot) return resumeStop(pilot, ctx.runId)!;
        const row=ctx.store.db.prepare('SELECT progress_vector_json FROM gap_assessments WHERE id=? AND task_set=?')
          .get(assessment,ctx.taskSet);
        const snapshot=JSON.parse(String(row?.progress_vector_json??'{}')).stopSnapshot;
        // Earlier versions didn't persist the distinction between provisional and final.
        // Re-evaluate those stops if a human gate could still be outstanding.
        const legacyHuman=!snapshot && [goalsDoc.globalAcceptance,...goalsDoc.goals.map(g=>g.acceptance)]
          .some(spec=>spec?.criteria.some(c=>c.gates.some(g=>g.kind==='human')));
        const checked=inspectCaptures(ctx.paths.root,ctx.config,audit.tree!);
        if(!row || legacyHuman || !checked.ok || checked.captures?.captureHash!==snapshot?.captureHash){
          if(audit.result.decision)ctx.store.db.prepare("UPDATE advisor_disputes SET phase='invalid' WHERE id=? AND phase='ready'").run(audit.result.decision);
          return {exitCode:0,status:'paused',processed:0,reason:'Stop evidence could not be confirmed during recovery. Resume for a fresh assessment.'};
        }
        if(snapshot?.handoff){
          recordPendingStop(ctx.store,ctx.taskSet,assessment,snapshot.handoff,'APPROVED',audit.feedback??'',
            snapshot.captureHash,audit.result.decision,()=>{
              audit.result.revalidate?.();
              if(!audit.current?.())throw new StaleDecision('Stop evidence changed before resume');
            });
          return {exitCode:0,status:'paused',processed:0,review:{gate:'Final approval',tree:audit.tree,hash:snapshot.captureHash,checks:'Advisor stop audit approved. Human sign-off remains open.'},reason:snapshot.handoff};
        }
        ctx.store.transaction(() => {
          audit.result.revalidate?.();
          if (!audit.current?.()) throw new StaleDecision('Stop evidence changed before resume');
          consume(ctx.store, audit.result.decision);
          ctx.store.updateGapAssessment(assessment, {
            stop_audit_verdict: 'APPROVED',
            stop_audit_feedback: audit.feedback,
          });
          ctx.store.updateRun(ctx.runId, {
            goals_approved_tree_sha: audit.tree,
            goals_sha256: goalsDoc.sha256,
            design_manifest_sha256: manifest.sha256,
          });
          ctx.store.addDecision({
            taskSet: ctx.taskSet,
            kind: 'goal_stop',
            summary: 'GOALS_MET confirmed after review recovery',
            rationale: audit.feedback ?? '',
          });
        });
        return { exitCode: 0, status: 'done', processed: 0, reason: 'Resumed approval on ' + audit.tree };
      }
      if (audit.verdict !== 'NEEDS_WORK')
        return { status: 'error', exitCode: 2, processed: 0, reason: audit.feedback };
      recoveredRejection = assessment;
    }
  } catch (e) {
    if (!(e instanceof StaleDecision)) throw e;
    return haltResult(ctx, { category: 'review_unavailable', reason: e.message }, 3, 0);
  }
  const effectiveMaxCycles = goalsDoc.frontMatter.maxCycles ?? ctx.config.goals.maxCycles;

  const currentDesignContextFor = (goalsList: GoalRow[], role: typeof ctx.config.goals.plannerRole) => {
    const openMustRefs = goalsList
      .filter((g) => g.priority === 'must' && g.status !== 'met')
      .flatMap((g) => goalsDoc.goals.find((pg) => pg.id === g.id)?.designRefs ?? []);
    return renderDesignContext(manifest, {
      budgetChars: ctx.config.goals.inlineDesignBudgetChars,
      priorityPaths: openMustRefs,
      readOnlyEvidenceMode: evidenceMode(ctx.config, role, ctx),
    });
  };

  // Strict read-only `--dry-run` fast path:
  // Never execute verify commands, recovery mutations, --replan, or persistent goal-state writes.
  if (flags.dryRun) {
    const dryGoals = buildDryRunGoalRows(ctx, goalsDoc);
    const allGoalTasksNow = ctx.store.listTasks(ctx.taskSet, { modeScope: 'goals' }).filter((t) => !t.parent_id);
    // Owner preferences never enter the planner's remediation queue.
    const openFindings = ctx.store.listReviewFindings({taskSet:ctx.taskSet,status:'open',excludePreferences:true});
    const recentReviews = ctx.store.recentReviewPasses(ctx.taskSet, 8);
    const globalSteerRows = ctx.store.pendingSteering(ctx.taskSet, GLOBAL_STEERING_KEY);
    const goalSteerRows = dryGoals.map((g) => ({
      goalId: g.id,
      rows: ctx.store.pendingSteering(ctx.taskSet, g.id),
    }));
    const contextPack = buildContextPack({modeScope:'goals',
      store: ctx.store,
      taskSet: ctx.taskSet,
      budgetChars: ctx.config.context.memoryBudgetChars,
      maxNotes: ctx.config.context.maxNotesPerSession,
      goal: ctx.goal,
    });
    const gapPrompt = buildGapAnalysisPrompt({
      assessmentNum: 1,
      tasksExecuted: 0,
      maxCycles: effectiveMaxCycles,
      finalAssessment: false,
      goalsDoc,
      activeGoals: dryGoals,
      designContext: currentDesignContextFor(dryGoals, ctx.config.goals.plannerRole),
      repoMap: ctx.config.context.repoMap ? buildRepoMap(ctx.paths.root) : '',
      gitLog: git(ctx.paths.root, ['log', '-n', '15', '--oneline']).stdout,
      gitStatus: git(ctx.paths.root, ['status', '--short']).stdout,
      baselineVerifySummary: 'Skipped (--dry-run: verification commands are not executed).',
      completedTasks: allGoalTasksNow,
      recentReviews,
      openFindings,
      contextPack,
      globalSteering: globalSteerRows.map((s) => `${s.author ? `${s.author}: ` : ''}${s.note}`).join('\n'),
      goalSteering: goalSteerRows.map((gs) => ({ goalId: gs.goalId, notes: gs.rows.map((s) => `${s.author ? `${s.author}: ` : ''}${s.note}`) })),
      allowedVerifyProfiles: ctx.config.verify.profiles,
      consecutiveReviewFixCycles: 0,
      maxReviewFixCycles: ctx.config.goals.maxReviewFixCycles,
      readOnlyEvidenceMode: evidenceMode(ctx.config, ctx.config.goals.plannerRole, ctx),
    });
    const gapRes = await runLiveGapAnalysis({
      config: ctx.config,
      runSession: runner,
      prompt: gapPrompt,
      validationCtx: {
        activeGoals: dryGoals,
        allowedVerifyProfiles: Object.keys(ctx.config.verify.profiles),
        openFindingKeys: new Set(openFindings.map((f) => f.finding_key)),
        openFindingKinds: new Map(openFindings.map((f) => [f.finding_key, f.pass_kind])),
      },
      taskId: 'gap_1',
    });
    if (!gapRes.ok || !gapRes.response) {
      return haltResult(ctx, { category: gapRes.haltCategory ?? 'planner_unavailable', reason: gapRes.error ?? 'Live Gap Analysis unavailable' }, 3, 0);
    }
    const decision = gapRes.response;
    ctx.log.info(`dry-run (goals): decision=${decision.decision}`);
    for (const gs of decision.goalStatuses) {
      ctx.log.info(`  ${gs.id}: ${gs.status}${gs.evidence ? ` — ${squash(gs.evidence, 100)}` : ''}`);
    }
    if (decision.nextTask) {
      ctx.log.info(`  proposed next task: ${decision.nextTask.title} [${decision.nextTask.origin}, role=${decision.nextTask.recommendedRole}]`);
    }
    return { exitCode: 0, status: 'done', processed: 0 };
  }

  // Establish immutable diff-gate baseline for this task set (reset only via reset --all or --baseline).
  const goalSetState = ctx.store.ensureGoalSetState(ctx.taskSet, initialBase, {
    // Leave the old hashes intact until syncGoalsToStore compares and advances them atomically.
    forceBaseline: flags.baseline !== undefined,
  });
  ctx.store.updateRun(ctx.runId, {
    mode: 'goals',
    goals_sha256: goalsDoc.sha256,
    design_manifest_sha256: manifest.sha256,
  });

  let { activeGoals, changeDiff } = syncGoalsToStore(ctx, goalsDoc, manifest.sha256);

  const maxTasks = flags.maxTasks !== undefined ? flags.maxTasks : ctx.config.limits.maxTasksPerRun;
  if (flags.maxIterations && flags.maxIterations > 0) {
    ctx.config = { ...ctx.config, ralph: { ...ctx.config.ralph, maxSessionsPerTask: flags.maxIterations, postReviewReserve: 0 } };
  }
  const budgetState: LoopBudgetState = { processed: 0, consecutiveFailures: 0, budgetCloseSent: false, maxTasks };

  const initialPolicy=planningPolicy(ctx);
  const currentDesignContext = (role: typeof ctx.config.goals.plannerRole) =>
    currentDesignContextFor(activeGoals, role);

  const refreshPlanningDocs = () => {
    pilot?.assertCurrent();
    goalsDoc = loadGoalsDoc(ctx.paths.goals, { maxBytes: ctx.config.goals.maxGoalsBytes });
    manifest = buildDesignManifest(ctx.paths, ctx.config, goalsDoc);
    protectedPaths = computeProtectedPaths(goalsDoc);
    ctx.protectedPaths = protectedPaths;
    ctx.exclude = acceptanceExcludes(ctx.paths, protectedPaths);
    ctx.goal = goalsDoc.intent || `Satisfy all mandatory goals in ${ctx.paths.goals}`;
    const synced = syncGoalsToStore(ctx, goalsDoc, manifest.sha256);
    activeGoals = synced.activeGoals;
    if (synced.changeDiff) changeDiff = synced.changeDiff;
    ctx.store.updateRun(ctx.runId, { goals_sha256: goalsDoc.sha256, design_manifest_sha256: manifest.sha256 });
  };

  /** Execute all pending durable review_passes for the current tree BEFORE planning another task. */
  const drainPendingReviews = async (startup = false): Promise<RalphRunResult | undefined> => {
    const liveNonProtected = worktreeRevision(ctx.paths.root, ctx.exclude)?.tree;
    const liveCommitTree = commitTreeRevision(ctx.paths.root, ctx.protectedPaths)?.tree;
    if (startup && liveNonProtected) {
      const recovered = recoverTaskReviews(ctx.store, {
        taskSet: ctx.taskSet, runId: ctx.runId, tree: liveNonProtected,
        goals: goalsDoc.sha256, design: manifest.sha256, retry: flags.retry,
      });
      for (const { failed, pass } of recovered) {
        const message = `Retrying incomplete ${pass.pass_kind} #${failed} as #${pass.id} for ${pass.source_task_id}`;
        addEvent(ctx, { type: pass.pass_kind, taskId: pass.source_task_id!, message });
        ctx.log.info(message);
      }
    }
    const pending = ctx.store.listReviewPasses({ taskSet: ctx.taskSet, status: 'pending' });
    for (const pass of pending) {
      const quit = quitAtBoundary(ctx, budgetState.processed);
      if (quit) return quit;
      if (!liveNonProtected || pass.reviewed_tree_sha !== liveNonProtected ||
          pass.goals_sha256 !== goalsDoc.sha256 || pass.design_manifest_sha256 !== manifest.sha256) {
        ctx.store.transaction(()=>{
          ctx.store.db.prepare("UPDATE advisor_disputes SET phase='invalid' WHERE task_set=? AND gate=? AND subject=? AND phase IN ('active','ready')")
            .run(ctx.taskSet,pass.pass_kind,String(pass.id));
          ctx.store.updateReviewPass(pass.id, { status: 'superseded', summary: 'candidate or requirements changed before pending review executed' });
        });
        continue;
      }
      const reviewCeiling = checkRunCeilings(ctx, pass.source_task_id ?? undefined);
      if (reviewCeiling) {
        await slackNotify(ctx, 'budgetExceeded', 'Run budget/ceiling exceeded', [reviewCeiling.reason]);
        return haltResult(ctx, reviewCeiling, 3, budgetState.processed);
      }
      const role = pass.pass_kind === 'art_pass' ? ctx.config.goals.artPass.role : ctx.config.goals.codeReview.role;
      let media:ReturnType<typeof captureInputs>|undefined;
      const taskManifest=ctx.config.goals.artPass.taskCaptureManifest;
      if(pass.review_policy?.includes(':task-captures:') && !taskManifest)
        throw new UsageError('Cannot resume a bound task review without the original manifest template',4);
      if(!pilot && pass.source_task_id && pass.pass_kind==='art_pass' && taskManifest){
        const captureManifest=taskManifest.replaceAll('{task}',pass.source_task_id);
        if(existsSync(join(ctx.paths.root,captureManifest))||pass.review_policy?.includes(':task-captures:')){
          const config={...ctx.config,goals:{...ctx.config.goals,artPass:{...ctx.config.goals.artPass,captureManifest}}};
          // A previously bound receipt is immutable, including during recovery.
          const inspection=pass.review_policy
            ? {ok:true as const,captures:standardCaptures(ctx.paths.root,config,liveNonProtected)}
            : inspectCaptures(ctx.paths.root,config,liveNonProtected);
          if(!inspection.ok){
            const key='capture-package-'+pass.id;
            const title='Invalid review evidence for '+pass.source_task_id;
            const detail=captureManifest+' — '+inspection.detail;
            const recommendation='Regenerate the capture package for the repair task and its exact tree. Submit it for independent art review.';
            ctx.store.transaction(()=>{
              ctx.store.updateReviewPass(pass.id,{status:'failed',verdict:'needs_work',summary:detail,
                review_policy:'review-v1:invalid-task-captures',blocking_open_count:1,findings_new:1,completed_at:nowIso()});
              ctx.store.upsertReviewFinding({runId:ctx.runId,taskSet:ctx.taskSet,reviewPassId:pass.id,
                cycleNum:pass.cycle_num,sourceTaskId:pass.source_task_id,passKind:'art_pass',
                reviewedTreeSha:pass.reviewed_tree_sha,findingKey:key,classification:'mandatory_defect',
                severity:'high',category:'capture_manifest',title,detail,files:[captureManifest],recommendation});
              ctx.store.addNote({taskSet:ctx.taskSet,taskId:pass.source_task_id,runId:ctx.runId,modeScope:'goals',
                category:'art_pass',kind:'blocker',evidenceRef:'art_pass/'+key,title,content:detail+' '+recommendation,importance:3});
            });
            addEvent(ctx,{type:'art_pass',taskId:pass.source_task_id,level:'warning',message:title+' — '+detail});
            continue;
          }
          const captures=inspection.captures!;
          const policy='review-v1:task-captures:'+captures.captureHash;
          if(pass.review_policy && pass.review_policy!==policy)throw new UsageError('Changed task captures',4);
          ctx.store.updateReviewPass(pass.id,{review_policy:policy});
          pass.review_policy=policy;
          media=captures;
        }
      }
      if(pass.pass_kind==='art_pass'&&pass.review_policy?.includes(':captures-v1:')){
        const captures=standardCaptures(ctx.paths.root,ctx.config,liveNonProtected);
        if(!captures||!pass.review_policy.endsWith(':captures-v1:'+captures.captureHash))
          throw new UsageError('Cannot resume a review on changed captures',4);
        media=captures;
      }
      if(pass.pass_kind==='art_pass'&&pass.review_policy?.includes(':media-v1:')){
        if(!pilot?.authorized)throw new UsageError('Missing workspace for pending media review',4);
        const attempts=pilot.authorized().scenarios.filter(s=>s.checkId==='ui.confirmation').map(s=>{
          const row=ctx.store.db.prepare("SELECT id FROM pilot_attempts WHERE workspace_id=? AND scenario=? AND criterion='ui.confirmation' ORDER BY rowid DESC LIMIT 1")
            .get(pilot.row.id,s.scopeId+'/'+s.scenarioId+'/public');
          return String(row?.id);
        });
        if(!verifyAttempts(pilot,attempts))throw new UsageError('Cannot resume review with stale captures',4);
        media=captureInputs(pilot,attempts);
        if(!pass.review_policy.endsWith(':media-v1:'+digest(JSON.stringify(media.delivery.map(a=>[a.artifactId,a.sha256])))))
          throw new UsageError('Media receipt changed before review recovery',4);
      }
      const ran = await executeReviewPass({ctx,media,
        root: ctx.paths.root,
        store: ctx.store,
        config: ctx.config,
        runSession: runner,
        pass,
        goalsDoc,
        designContext: currentDesignContext(role),
        commitTreeSha: liveCommitTree ?? pass.reviewed_tree_sha,
        protectedPaths: ctx.protectedPaths,
        readOnlyEvidenceMode: evidenceMode(ctx.config, role, ctx),
      });
      if (!ran.ok) {
        return haltResult(ctx, { category: ran.haltCategory ?? 'review_unavailable', reason: `${pass.pass_kind} failed: ${ran.error ?? 'unavailable'}`, taskId: pass.source_task_id ?? undefined }, 3, budgetState.processed);
      }
      addEvent(ctx, {
        taskId: pass.source_task_id ?? undefined,
        type: pass.pass_kind,
        level: ran.blockingOpenCount > 0 ? 'warning' : 'info',
        message: `${pass.pass_kind} #${pass.id} ${ran.pass.verdict} (new=${ran.pass.findings_new}, resolved=${ran.pass.findings_resolved}, blocking=${ran.blockingOpenCount})`,
      });
      if(ran.ownerReview)return {exitCode:0,status:'paused',processed:budgetState.processed,review:{gate:'Art dispute',pass:pass.id},reason:ran.ownerReview};
      liveProgress.get(ctx.paths)?.review(pass.source_task_id??'Goals',pass.pass_kind,ran.pass.verdict??'unknown',ran.blockingOpenCount);
      if (pass.pass_kind === 'code_review') {
        await slackNotify(ctx, 'codeReview', `Code review ${ran.pass.verdict}: ${pass.source_task_id ?? 'repo'}`, [ran.pass.summary ?? ''], pass.source_task_id ?? undefined);
      } else {
        await slackNotify(ctx, 'artPass', `Art pass ${ran.pass.verdict}: ${pass.source_task_id ?? 'repo'}`, [ran.pass.summary ?? ''], pass.source_task_id ?? undefined);
      }
    }
    return quitAtBoundary(ctx, budgetState.processed);
  };

  // ── Step 0a: Unfinished synthesized tasks (finalizing reconciliation, --replan, stale-plan check, resume) ──
  let latestVerifySummary: string | undefined;
  const allGoalTasks = ctx.store.listTasks(ctx.taskSet, { modeScope: 'goals' }).filter((t) => !t.parent_id);
  const unfinished = allGoalTasks.filter((t) => !['done', 'accepted', 'superseded'].includes(t.status));

  for (const ut of unfinished) {
    const pending=pilot?undefined:pendingAttempt(ctx.store,ctx.taskSet,ut.id);
    if(pending && !flags.replan){
      const stop=await checkLoopControlsAndBudgets(ctx,budgetState,{nextTaskId:ut.id});
      if(stop)return stop;
      const outcome=await resumeAttempt(ctx,ut.id,makeRunner(ctx),{goals:goalsDoc.sha256,design:manifest.sha256});
      const terminal=await finalizeTaskOutcome(ctx,toDynamicTaskObject(ut),outcome,budgetState);
      if(terminal)return terminal;
      continue;
    }
    const utPreProtected = parsePersistedSnapshot(ut.pre_protected_snapshot_json);
    const recoveryProtected = unionProtectedPaths(ctx.protectedPaths, utPreProtected);

    // 1. Crash reconciliation for Git-committed / DB-unfinalized task (`status === 'finalizing'`).
    if (ut.status === 'finalizing' && ctx.store.pendingSubtasks(ut.id, ctx.taskSet).length) {
      if (pilot) throw new UsageError('Cannot recover pilot finalization with pending subtasks');
      // A prior version may have promoted this parent with an unfinished obligation.
      ctx.store.updateTask(ut.id, ctx.taskSet, { status: 'running', approved_tree_sha: null });
    } else if (ut.status === 'finalizing' && ut.finalizing_tree_sha) {
      const headTree = git(ctx.paths.root, ['rev-parse', 'HEAD^{tree}']).stdout;
      if (pilot && (ut.branch !== pilot.row.branch || ut.base_sha !== pilot.row.current_sha ||
        !ut.finalizing_non_protected_tree_sha || (pilot.row.pending_task && pilot.row.pending_task !== ut.id))) {
        throw new UsageError('Mismatched pilot finalization intent');
      }
      const landed = !pilot || (!!pilot.row.pending_commit && headSha(ctx.paths.root) === pilot.row.pending_commit);
      if (landed && headTree === ut.finalizing_tree_sha) {
        if (pilot && (commitTreeRevision(ctx.paths.root, recoveryProtected)?.tree !== headTree ||
            worktreeRevision(ctx.paths.root, ctx.exclude)?.tree !== ut.finalizing_non_protected_tree_sha)) {
          throw new UsageError('Private candidate changed during finalization recovery');
        }
        // Sync index atomically preserving staged protected edits (in case crash occurred between update-ref and index swap).
        if (recoveryProtected.length) {
          const swap = atomicReplaceIndexPreserving(ctx.paths.root, ut.finalizing_tree_sha, recoveryProtected, { runId: ctx.runId });
          if (!swap.ok) {
            return haltResult(ctx, { category: 'git', reason: `could not atomically sync index during finalizing recovery: ${swap.error}`, taskId: ut.id }, 3, 0);
          }
        }
        const effectiveSha = headSha(ctx.paths.root) ?? null;
        const nonProt = ut.finalizing_non_protected_tree_sha ?? worktreeRevision(ctx.paths.root, ctx.exclude)?.tree ?? ut.finalizing_tree_sha;
        const completedCount = allGoalTasks.filter((t) => ['done', 'accepted'].includes(t.status)).length + 1;
        const changed = changedFilesSince(ctx.paths.root, ut.base_sha ?? EMPTY_TREE_SHA, ctx.exclude);
        ctx.store.transaction(() => {
          pilot?.finish(ut.id, effectiveSha!, ut.finalizing_tree_sha!, nonProt);
          ctx.store.updateTask(ut.id, ctx.taskSet, {
            status: 'done',
            ...(effectiveSha ? { final_commit_sha: effectiveSha } : {}),
            final_commit_tree_sha: ut.finalizing_tree_sha,
            final_non_protected_tree_sha: nonProt,
            finalizing_tree_sha: null,
            finalizing_non_protected_tree_sha: null,
            summary: ut.summary || 'done (reconciled after finalizing crash)',
          });
          enqueuePostTaskReviewsInTx({
            store: ctx.store,
            config: ctx.config,
            runId: ctx.runId,
            taskSet: ctx.taskSet,
            cycleNum: ut.cycle_num ?? completedCount,
            tasksCompletedCount: completedCount,
            sourceTaskId: ut.id,
            baseSha: ut.base_sha ?? EMPTY_TREE_SHA,
            reviewedTreeSha: nonProt,
            goalsSha256: ut.planning_goals_sha256 ?? goalsDoc.sha256,
            designManifestSha256: ut.planning_design_sha256 ?? manifest.sha256,
            changedFiles: changed,
            targetGoalIds: ut.goalIds,
            activeGoals,
          });
        });
        addEvent(ctx, { taskId: ut.id, type: 'status', message: `reconciled Git-committed finalizing task ${ut.id} -> done + enqueued reviews` });
        continue;
      }
      // Git commit had not landed yet; downgrade to `reviewing` for normal resumption/replan.
      ctx.store.transaction(() => {
        pilot?.abandonIntent(ut.id);
        ctx.store.updateTask(ut.id, ctx.taskSet, { status: 'reviewing' });
      });
    }

    // 2. Explicit operator recovery via `--replan`: supersede unfinished task & safely restore non-protected code.
    if (flags.replan) {
      try {
        if(pending)checkReplan(ctx,ut.id,pending);
        const dirtyNonProt = nonProtectedDirtyFiles(ctx.paths.root, recoveryProtected);
        if (dirtyNonProt.length) {
          if (!ut.pre_task_ref || (ut.branch && currentBranch(ctx.paths.root) !== ut.branch)) {
            throw new UsageError(
              `--replan cannot safely restore dirty non-protected files for ${ut.id} (${dirtyNonProt.slice(0, 5).join(', ')}): missing pre_task_ref or branch changed. Clean or commit non-protected files manually and retry.`,
              4,
            );
          }
          const saved = createCheckpoint(ctx.paths.root, ut.id, `replan-${stamp()}`, { preserveHeadFor: recoveryProtected, captureIndex: !!pending });
          if (!saved) throw new UsageError(`--replan could not checkpoint dirty non-protected code for ${ut.id}`, 4);
          const restored = restoreCheckpoint(ctx.paths.root, ut.pre_task_ref, saved, ut.branch ?? undefined, {
            skipPaths: recoveryProtected,
            allowProtectedDrift: true,
            preProtectedSnapshot: utPreProtected,
            runId: ctx.runId,
          });
          if (!restored) {
            throw new UsageError(`--replan could not safely restore ${ut.pre_task_ref} (dirty non-protected code saved at ${saved.ref}); inspect worktree manually`, 4);
          }
          ctx.store.addNote({modeScope:'goals',runId:ctx.runId,
            taskSet: ctx.taskSet,
            taskId: ut.id,
            category: 'handoff',
            title: `Replan superseded ${ut.id}`,
            content: `Operator invoked --replan; non-protected work saved to ${saved.ref} and restored to ${ut.pre_task_ref} while preserving protected planning docs.`,
            tags: ['replan'],
            importance: 3,
          });
        }
        ctx.store.transaction(()=>{
          if(pending)retireAttempt(ctx.store,ctx.taskSet,ut.id,pending.phase);
          supersedeTree(ctx.store,ctx.taskSet,ut.id,'superseded by --replan');
        });
      }catch(error){
        if(!pending || !(error instanceof ReassessmentHeld || error instanceof UsageError))throw error;
        addEvent(ctx,{taskId:ut.id,type:'blocked',level:'error',message:error.message});
        return {exitCode:2,status:'error',processed:budgetState.processed,reason:error.message,review:recoveryReview(ut.id,pending)};
      }
      addEvent(ctx, { taskId: ut.id, type: 'status', message: `superseded unfinished task ${ut.id} via --replan` });
      continue;
    }

    // 3. Stale synthesized plan invalidation when requirements changed without --replan.
    const saved=readHandoff(ctx.store,ut);
    const fresh=undispatched(ctx.store,ut);
    // A v18 plan may have passed pre-review before adaptive budgets shipped.
    // Configuration bytes, routes and every other setting must still match.
    const compatible=ut.implementation_plan && saved && (saved.basis.policy===planningPolicy(ctx,true) ||
      (saved.basis.policy && [planningPolicy(ctx,false,true),planningPolicy(ctx,true,true)].includes(saved.basis.policy)));
    const reqChanged = (saved && ((!compatible && saved.basis.policy!==initialPolicy) ||
      (fresh && saved.basis.tree!==worktreeRevision(ctx.paths.root,ctx.exclude)?.tree))) ||
      (ut.planning_goals_sha256 && ut.planning_goals_sha256 !== goalsDoc.sha256)
      || (ut.planning_design_sha256 && ut.planning_design_sha256 !== manifest.sha256);
    if(saved && fresh && (reqChanged || saved.steeringRevision!==steeringRevision(ctx.store,ctx.taskSet))){
      discardSelection(ctx.store,saved,'Inputs changed before the first worker session');
      continue;
    }
    if (reqChanged) {
      const dirtyNonProt = nonProtectedDirtyFiles(ctx.paths.root, recoveryProtected);
      if (fresh && dirtyNonProt.length === 0) {
        ctx.store.updateTask(ut.id, ctx.taskSet, { status: 'superseded', summary: 'superseded automatically: requirements changed before execution' });
        addEvent(ctx, { taskId: ut.id, type: 'goals_changed', message: `superseded stale pending task ${ut.id} because GOALS.md/design docs changed` });
        continue;
      }
      const cliFlags = formatGoalCliFlags(ctx, { includeMode: true });
      const msg = `stale_plan_requirements_changed: unfinished task ${ut.id} (${ut.status}) was synthesized against older GOALS.md/design docs. Run \`symphony run --replan${cliFlags}\` to supersede ${ut.id} while keeping doc edits, or revert doc edits before resuming.`;
      addEvent(ctx, { taskId: ut.id, type: 'blocked', level: 'error', message: msg });
      return { exitCode: 2, status: 'error', processed: 0, reason: msg };
    }

    // 4. Held blocked/failed task without --retry stops cleanly when onBlocked=stop.
    if ((ut.status === 'blocked' || ut.status === 'failed') && !flags.retry) {
      if (ctx.config.execution.onBlocked === 'stop') {
        return { exitCode: 2, status: 'error', processed: 0, reason: `task ${ut.id} is ${ut.status} (use --retry or --replan)` };
      }
      continue;
    }

    // 5. Resume unfinished `D{nn}` cleanly (respecting task/cycle limits).
    if ((effectiveMaxCycles > 0 && budgetState.processed >= effectiveMaxCycles)
      || (maxTasks > 0 && budgetState.processed >= maxTasks)) {
      break;
    }
    const resumeCtrl = await checkLoopControlsAndBudgets(ctx, budgetState, { nextTaskId: ut.id, enforceMaxTasks: false });
    if (resumeCtrl) return resumeCtrl;

    const resumedTask = toDynamicTaskObject(ut);
    if (ut.spec_markdown) ctx.taskBodies.set(ut.id,saved?taskInput(saved):ut.spec_markdown);
    let verifyPlan;
    try {
      verifyPlan = resolveGoalVerifyPlan(ctx.config, ctx.paths.root, { goalsDoc, verifyProfiles: ut.verifyProfiles });
    } catch (error) {
      return haltResult(ctx, { category: 'verification', reason: (error as Error).message, taskId: ut.id }, 3, budgetState.processed);
    }
    const completedSoFar = ctx.store.listTasks(ctx.taskSet, { modeScope: 'goals' }).filter((t) => !t.parent_id && ['done', 'accepted'].includes(t.status)).length;
    const outcome = await runTask(ctx, resumedTask, {
      preReviewMode: ctx.config.goals.preReviewMode,
      verifyPlan,
      suggestedChecks:saved?.selected.suggestedChecks,
      ...(ut.selection_context ? { selectionContext: ut.selection_context } : {}),
      onFinalizeInTx: (info) => {
        const changed = changedFilesSince(ctx.paths.root, info.baseSha, ctx.exclude);
        enqueuePostTaskReviewsInTx({
          store: ctx.store,
          config: ctx.config,
          runId: ctx.runId,
          taskSet: ctx.taskSet,
          cycleNum: ut.cycle_num ?? completedSoFar + 1,
          tasksCompletedCount: completedSoFar + 1,
          sourceTaskId: ut.id,
          baseSha: info.baseSha,
          reviewedTreeSha: info.nonProtectedTreeSha,
          goalsSha256: goalsDoc.sha256,
          designManifestSha256: manifest.sha256,
          changedFiles: changed,
          targetGoalIds: ut.goalIds,
          activeGoals,
        });
      },
    });
    const terminal = await finalizeTaskOutcome(ctx, resumedTask, outcome, budgetState);
    if (outcome.verifySummary) {
      latestVerifySummary = `After resumed task ${ut.id} (${outcome.kind}${outcome.nonProtectedTreeSha ? `, tree ${outcome.nonProtectedTreeSha.slice(0, 10)}` : ''}):\n${outcome.verifySummary}`;
    }
    if (terminal) return terminal;
    if ((effectiveMaxCycles > 0 && budgetState.processed >= effectiveMaxCycles)
      || (maxTasks > 0 && budgetState.processed >= maxTasks)) {
      break;
    }
  }

  // ── Step 0b: Complete all outstanding pending durable review_passes BEFORE Gap Analysis ──
  const beforeReviews = quitAtBoundary(ctx, budgetState.processed);
  if (beforeReviews) return beforeReviews;
  const revHalt = await drainPendingReviews(true);
  if (revHalt) return revHalt;

  // ── Step 0c: Optional Cycle 1 Baseline Verify (non-fatal evidence; refreshed after every task) ──

  if (!latestVerifySummary && ctx.config.goals.baselineVerifyOnStart) {
    const basePlan = resolveGoalVerifyPlan(ctx.config, ctx.paths.root, { goalsDoc });
    if (basePlan.baseline.length) {
      const lines: string[] = [];
      for (const step of basePlan.baseline) {
        const r = await runCheck(ctx.paths, step.command, Math.max(1000, Math.round(step.timeoutMin * 60_000)),
          {signal:ctx.signal,exclude:ctx.exclude,scenario:'startup',criterion:step.label});
        const quit = quitAtBoundary(ctx, budgetState.processed);
        if (quit) return quit;
        if (ctx.paths.pilot && r.code === null) throw new UsageError('Startup verification inconclusive: '+r.output);

        lines.push(`[${step.label}] ${step.command}: ${r.ok ? 'pass' : `fail (exit ${r.code ?? 'none'})`}${r.output ? ` — ${squash(r.output, 240)}` : ''}`);
      }
      latestVerifySummary = `Initial baseline verify (before tasks):\n${lines.join('\n')}`;
    } else {
      latestVerifySummary = 'No verify command configured or inferred yet (greenfield / unconfigured baseline).';
    }
  }

  // ── Convergence tracking state ──────────────────────────────────────────────
  let assessmentNum = 0;
  let tasksExecuted = budgetState.processed;
  let consecutiveStopAttempts = recoveredRejection?1:0;
  let totalStopAttempts = consecutiveStopAttempts;
  let stopRejections = consecutiveStopAttempts;
  const visitedTrees=new Set<string>();
  const visitedProgressStates=new Set<string>();
  let comparison='';
  let previousProgress:ProgressVector|undefined;
  let previousTask:string|null=null;
  let previousOptions='[]';

  // Global belt-and-suspenders safety cap on assessments.
  const hardAssessmentCap = effectiveMaxCycles > 0
    ? effectiveMaxCycles * 2 + Math.max(2, ctx.config.goals.maxStopAttemptsPerRun) + 6
    : 500;

  for (;;) {
    refreshPlanningDocs();
    const ctrlStop = await checkLoopControlsAndBudgets(ctx, budgetState, { enforceMaxTasks: false });
    if (ctrlStop) return ctrlStop;

    assessmentNum += 1;
    if (assessmentNum > hardAssessmentCap) {
      return { exitCode: 2, status: 'error', processed: budgetState.processed, reason: `hard assessment ceiling (${hardAssessmentCap}) reached without convergence` };
    }

    const revision=goalsDoc.sha256+'/'+manifest.sha256+'/'+initialPolicy;
    if(planningPolicy(ctx)!==initialPolicy)throw new UsageError('Settings changed. Reload before planning.',4);
    if(revision!==comparison){
      comparison=revision;
      previousProgress=undefined;
      previousTask=null;
      previousOptions='[]';
      visitedProgressStates.clear();
      visitedTrees.clear();
      const history=ctx.store.listGapAssessments({taskSet:ctx.taskSet,limit:10000});
      let priorStop=true;
      for(const a of history){
        if(a.goals_sha256!==goalsDoc.sha256 || a.design_manifest_sha256!==manifest.sha256)break;
        const progress:ProgressVector|null=JSON.parse(a.progress_vector_json ?? 'null');
        if(progress?.version!==1 || progress.policy!==initialPolicy)break;
        if(a.selected_task_id)priorStop=false;
        if(a.id!==recoveredRejection && priorStop && a.decision==='goals_met' && a.verify_status!=='pending_human' && a.stop_audit_verdict!=='APPROVED' && !a.stop_audit_verdict?.includes('SKIPPED')){
          const oldRun=ctx.store.getRun(a.run_id);
          if(oldRun?.status==='running'||oldRun?.status==='error'||oldRun?.status==='halted'||oldRun?.status==='starting'){
            consecutiveStopAttempts++;
            totalStopAttempts++;
            if(a.stop_audit_verdict==='NEEDS_WORK')stopRejections++;
          }
        }
        if(!previousProgress){
          previousProgress=progress;
          previousTask=a.selected_task_id;
          previousOptions=a.lookahead_json;
        }
        visitedProgressStates.add(progressStateKey(progress));
        if(a.tree_sha)visitedTrees.add(a.tree_sha);
      }
    }
    if(recoveredRejection){
      recoveredRejection=undefined;
      const limits=ctx.config.goals;
      if(limits.maxStopRejections>0&&stopRejections>limits.maxStopRejections||
         limits.maxConsecutiveStopAttempts>0&&consecutiveStopAttempts>=limits.maxConsecutiveStopAttempts||
         limits.maxStopAttemptsPerRun>0&&totalStopAttempts>=limits.maxStopAttemptsPerRun)
        return {exitCode:2,status:'error',processed:budgetState.processed,reason:'Stop limit reached after recovered audit rejection'};
    }
    const planTree=worktreeRevision(ctx.paths.root,ctx.exclude)?.tree;
    if(!planTree)throw new UsageError('Cannot snapshot planning inputs',4);
    const lastDelivery=previousTask ? ctx.store.getTask(previousTask,ctx.taskSet) : undefined;
    const probe=ctx.config.goals.progressProbe;
    let itemChanges:ReturnType<typeof itemDelta>|undefined;
    const rules=calibrationRules(ctx.config);
    let checkpoints:CheckpointState[]=[];
    let verified:string[]=[];
    let calibration=rules[0];
    let activePeers=():string[]=>[];
    if(calibration && !probe)throw new UsageError('Calibration requires a progressProbe',4);
    let calibrationReady=!calibration;
    let referenceVerified=false;
    for(const id of rules.flatMap(rule=>rule.focusGoals ?? [])){
      if(!activeGoals.some(g=>g.id===id))throw new UsageError('Unknown calibration focus goal '+id,4);
    }
    if(probe){
      if(pilot)throw new UsageError('progressProbe requires standard mode',4);
      if(rules.some(r=>r.checkpoint))invalidateCheckpointRequest(ctx.store,ctx.taskSet);
      const check=await runCheck(ctx.paths,probe,ctx.config.verify.timeoutMin*60000,
        {signal:ctx.signal,exclude:ctx.exclude,scenario:'progress',criterion:'verified-items',expectedTree:planTree});
      if(!check.ok)throw new UsageError('Progress probe failed. Check its command and verified item list.',4);
      if(worktreeRevision(ctx.paths.root,ctx.exclude)?.tree!==planTree)
        throw new UsageError('Progress probe changed the candidate',4);
      const ids=eligibleItems(rules,readVerifiedItems(check.output));
      verified=ids;
      checkpoints=restoreCheckpoints(ctx.store,ctx.taskSet,rules,ids,goalsDoc.sha256,manifest.sha256);
      const grouped=rules.some(r=>r.waitFor);
      if(grouped && openBlockingFindings(ctx.store,ctx.taskSet,ctx.config).length)
        invalidateGroupRequest(ctx.store,ctx.taskSet);
      for (const group of calibrationGroups(ctx.config)) {
        // Only inspect partial references when a progress handoff is needed.
        activePeers=()=>group.map(r=>{
          let status='unverified';
          if(ids.includes(r.item)){
            try{
              const c={...ctx,config:forCalibration(ctx.config,r),tree:planTree,goals:goalsDoc.sha256,design:manifest.sha256};
              status=calibrated(c)?'approved':'verified';
            }catch(error){
              if(!(error instanceof UsageError))throw error;
              status='unverified (check evidence)';
            }
          }
          const missing=r.checkpoint?.required.filter(id=>!ids.includes(id));
          return r.item+' · '+status+' · '+(r.manifest??'progress probe')+
            (missing?.length?' · missing '+missing.join(', '):'');
        });
        const rule=group.find(r=>!ids.includes(r.item))??group[0];
        if(grouped && !ids.includes(rule.item))invalidateGroupRequest(ctx.store,ctx.taskSet);
        if(group.length>1 && group.every(r=>ids.includes(r.item))){
          calibration=rule;
          referenceVerified=true;
          calibrationReady=false;
          const c={...ctx,tree:planTree,goals:goalsDoc.sha256,design:manifest.sha256};
          const peers=group.map(r=>r.item+' · '+(r.manifest??'verified by progress probe'));
          try{
            const blocked=openBlockingFindings(ctx.store,ctx.taskSet,ctx.config).length;
            const proof=groupProof(c,group);
            const waiting=blocked?proof.entries.filter(e=>!e.approved):requestGroup(c,group,proof);
            if(!waiting.length){calibrationReady=true;continue;}
            if(blocked)break;
            const references=proof.entries.map(e=>
              e.rule.item+' · '+(e.rule.manifest??'progress probe')+' · revision '+e.proof.revision+
              ' · '+(e.approved?'approved':'awaiting owner'));
            const commands=waiting.map(e=>'symphony approve --global '+calibrationKey(ctx.config,e.rule)+' --by '+JSON.stringify(e.rule.approver??'<name>')+formatGoalCliFlags(ctx));
            const reason='Inspect the verified references together. Record each outstanding decision separately.\n'+commands.join('\n');
            addEvent(ctx,{type:'pending_human',message:reason});
            return {status:'paused',exitCode:0,processed:budgetState.processed,reason,review:{
              gate:'Calibration',peers:references,referenceTrees:proof.entries.map(e=>e.proof.revision),
              checks:'All group items verified. No open blocking findings.'}};
          }catch(error){
            if(!(error instanceof UsageError))throw error;
            invalidateGroupRequest(ctx.store,ctx.taskSet);
            return {status:'paused',exitCode:0,processed:budgetState.processed,reason:error.message,review:{gate:'Calibration',peers}};
          }
        }
        calibration=rule;
        referenceVerified=ids.includes(rule.item);
        calibrationReady=false;
        if(!referenceVerified) break;
        const c={...ctx,config:forCalibration(ctx.config,rule),tree:planTree,goals:goalsDoc.sha256,design:manifest.sha256};
        let reference;
        try {reference=calibrationProof(c);}
        catch(error){
          if(!(error instanceof UsageError))throw error;
          const reason='Calibration evidence unavailable for '+calibration.item+'. '+error.message;
          addEvent(ctx,{type:'pending_human',message:reason});
          return {status:'paused',exitCode:0,processed:budgetState.processed,reason,review:{gate:'Calibration',manifest:rule.manifest}};
        }
        calibrationReady=calibrated(c,reference);
        if(calibrationReady) continue;
        if(openBlockingFindings(ctx.store,ctx.taskSet,ctx.config).length) break;
        const proof=requestCalibration(c,reference);
        const reason='Calibration required for '+calibration.item+' at '+reference.revision+' (proof '+proof+'). '+
          'Inspect the reference and run symphony approve --global '+calibrationKey(ctx.config,rule)+' --by '+JSON.stringify(calibration.approver??'<name>')+formatGoalCliFlags(ctx);
        addEvent(ctx,{type:'pending_human',message:reason});
        return {status:'paused',exitCode:0,processed:budgetState.processed,reason,review:{gate:'Calibration',manifest:rule.manifest,tree:reference.revision,hash:reference.captureHash,checks:'Progress probe verified '+calibration.item+'. No open blocking findings.'}};
      }
      itemChanges=itemDelta(previousProgress?.verifiedItems ?? ids,ids);
      if(itemChanges.lost.length)addEvent(ctx,{type:'goal_regression',level:'warning',
        message:'Progress probe lost '+itemChanges.lost.length+' verified item(s)'});
    }
    const delivery=!probe && !!lastDelivery && reviewedDelivery(ctx.store,lastDelivery,planTree,visitedTrees);
    visitedTrees.add(planTree);
    const planHead=headSha(ctx.paths.root)??null;
    const planInputs=inputRevision(ctx.store,ctx.taskSet);
    const ledger=gateLedger(ctx.store,ctx.taskSet,goalsDoc,manifest.sha256,planTree,previousProgress?.ledger?.baseline ?? previousProgress?.ledger?.verified);
    const repeats=new Map(Object.entries(previousProgress?.repeat ?? {}));
    const consecutiveReviewFixCycles=previousProgress?.reviewFixes ?? 0;
    // A fresh proof resets that criterion and any gap addressing the goal.
    for(const key of repeats.keys()){
      if(ledger.added.some(k=>key===k || (key.startsWith('gap/') && targetsGoal(key,k.split('/')[0]))))repeats.delete(key);
    }
    // The planner reports the outcome of the last action in this same response.
    // Defer its limit until the new status is known. The transaction still enforces it.
    const assessing=new Set(previousTask?previousProgress?.keys:[]);
    // A one-shot owner direction after a progress hold authorizes a fresh
    // approach. Leave hard caps, verification, findings and approvals intact.
    const globalSteerRows = ctx.store.pendingSteering(ctx.taskSet, GLOBAL_STEERING_KEY);
    const state=!calibrationReady && calibration?.checkpoint ? checkpoints.find(s=>s.item===calibration.item) : undefined;
    const checkpoint=state && checkpointFocus(calibration,verified,state);
    const exhausted=checkpoint && checkpoint.stalled>=checkpoint.maxStalledTasks;
    const directed=exhausted && globalSteerRows.some(s=>s.duration==='once');
    if(checkpoint && state){
      const summary=calibration.item+' · outcomes '+checkpoint.satisfied.length+'/'+calibration.checkpoint!.required.length+
        ' · missing '+(checkpoint.missing.join(', ')||'none')+' · submission '+(referenceVerified?'verified':'pending')+
        ' · stalled '+state.stalled+'/'+checkpoint.maxStalledTasks+' · attempts '+state.attempts+
        (checkpoint.setupRemaining!==undefined?' · setup remaining '+checkpoint.setupRemaining:'')+
        ' · recorded task sessions '+state.sessionSeconds+'s';
      ctx.log.info('Checkpoint '+summary);
      if(exhausted && !directed){
        const last=state.lastTask && ctx.store.getTask(state.lastTask,ctx.taskSet);
        const reason='Direction required for '+summary+'. Inspect the last attempt and steer a new approach before resuming.';
        addEvent(ctx,{type:'pending_human',message:reason});
        return {status:'paused',exitCode:0,processed:budgetState.processed,reason,review:{
          gate:'Milestone progress',tree:planTree,peers:activePeers(),checks:latestVerifySummary,
          detail:last?last.id+' · '+last.title+' · '+(last.summary||last.status):undefined}};
      }
    }
    const redirected=directed || !calibrationReady && !!calibration?.focusGoals && !previousTask &&
      !!previousProgress?.progressHold && globalSteerRows
        .some(s=>s.duration==='once' && s.id>previousProgress!.progressHold!.lastSteering);
    if(redirected)repeats.clear();
    const parked=new Set([...repeats].filter(([key,count])=>ctx.config.goals.maxSameGapRepeats>0 &&
      count>ctx.config.goals.maxSameGapRepeats && !assessing.has(key)).map(([key])=>key));
    const satisfied=new Set(ledger.verified);
    for(const goal of goalsDoc.goals){
      const criteria=goal.acceptance?.criteria.filter(c=>c.blocking) ?? [];
      if(criteria.length && criteria.every(c=>satisfied.has(goal.id+'/'+c.id)))satisfied.add(goal.id);
    }
    const finalAssessment = (effectiveMaxCycles > 0 && tasksExecuted >= effectiveMaxCycles)
      || (maxTasks > 0 && tasksExecuted >= maxTasks);

    const allGoalTasksNow = ctx.store.listTasks(ctx.taskSet, { modeScope: 'goals' }).filter((t) => !t.parent_id);
    const openFindings = ctx.store.listReviewFindings({taskSet:ctx.taskSet,status:'open',excludePreferences:true});
    const recentReviews = ctx.store.recentReviewPasses(ctx.taskSet, 8);
    const goalSteerRows = activeGoals.map((g) => ({
      goalId: g.id,
      rows: ctx.store.pendingSteering(ctx.taskSet, g.id),
    }));

    const contextPack = buildContextPack({modeScope:'goals',
      store: ctx.store,
      taskSet: ctx.taskSet,
      budgetChars: ctx.config.context.memoryBudgetChars,
      maxNotes: ctx.config.context.maxNotesPerSession,
      goal: ctx.goal,

    });

    const rejections=pilot?[]:parkedAttempts(ctx,goalsDoc.sha256,manifest.sha256);
    const rejectedApproaches=new Map<string,string>();
    for(const t of allGoalTasksNow){
      if(!t.summary?.startsWith('Strategy rejected'))continue;
      const h=readHandoff(ctx.store,t);
      if(h?.selected.approach && h.basis.tree===planTree && h.basis.goals===goalsDoc.sha256 && h.basis.design===manifest.sha256)
        for(const k of actionKeys(h.selected))rejectedApproaches.set(k,h.selected.approach);
    }
    const focus = !calibrationReady && calibration?.focusGoals ? {
      item:calibration.item,goalIds:calibration.focusGoals,verified:referenceVerified,checkpoint,
      blockers:openBlockingFindings(ctx.store,ctx.taskSet,ctx.config).map(f=>f.finding_key),
    } : undefined;
    const gapPrompt = buildGapAnalysisPrompt({
      focus,
      continuity:'## Current evidence, prior options and attempts (controller)\n'+JSON.stringify({
        ...(rejections.length?{rejections,guidance:'Retain unresolved requirements. Use a new task on current HEAD. Never repeat rejected methods without changed inputs. Pick another focus goal or report a global wait if no authorized alternative remains.'}:{}),
        ledger,delivery,itemChanges,calibration:calibration && {item:calibration.item,calibrationReady,
          instruction:'Establish this verified reference before scaling dependent work.'},satisfied:[...satisfied],options:JSON.parse(previousOptions),attempts:Object.fromEntries(repeats),
        parked:[...parked],recentStrategies:allGoalTasksNow.slice(-3).map(t=>{
          const handoff=readHandoff(ctx.store,t);
          return [t.id,handoff?.selected.approach,handoff?.selected.hypothesis,handoff?.selected.disproof,t.summary];
        })}),
      assessmentNum,
      tasksExecuted,
      maxCycles: effectiveMaxCycles,
      finalAssessment,
      goalsDoc,
      activeGoals,
      designContext: currentDesignContext(ctx.config.goals.plannerRole),
      repoMap: ctx.config.context.repoMap ? buildRepoMap(ctx.paths.root) : '',
      gitLog: git(ctx.paths.root, ['log', '-n', '15', '--oneline']).stdout,
      gitStatus: git(ctx.paths.root, ['status', '--short']).stdout,
      latestVerifySummary,
      completedTasks: allGoalTasksNow,
      recentReviews,
      openFindings,
      contextPack,
      globalSteering: globalSteerRows.map((s) => `${s.author ? `${s.author}: ` : ''}${s.note}`).join('\n'),
      goalSteering: goalSteerRows.map((gs) => ({ goalId: gs.goalId, notes: gs.rows.map((s) => `${s.author ? `${s.author}: ` : ''}${s.note}`) })),
      goalsChangeDiff: changeDiff,
      allowedVerifyProfiles: ctx.config.verify.profiles,
      consecutiveReviewFixCycles,
      maxReviewFixCycles: ctx.config.goals.maxReviewFixCycles,
      readOnlyEvidenceMode: evidenceMode(ctx.config, ctx.config.goals.plannerRole, ctx),
    });
    changeDiff = undefined;

    const gapRes = await runLiveGapAnalysis({
      config: ctx.config,
      runSession: runner,
      prompt: gapPrompt,
      validationCtx: {
        focus,activeGoals,rejections,rejectedApproaches,knownCriteria:new Set(Object.keys(ledger.receipts)),satisfied,parked,
        allowedVerifyProfiles: Object.keys(ctx.config.verify.profiles),
        openFindingKeys: new Set(openFindings.map((f) => f.finding_key)),
        openFindingKinds: new Map(openFindings.map((f) => [f.finding_key, f.pass_kind])),
      },
      taskId: `gap_${assessmentNum}`,
    });
    if (!gapRes.ok || !gapRes.response) {
      return haltResult(ctx, { category: gapRes.haltCategory ?? 'planner_unavailable', reason: gapRes.error ?? 'Live Gap Analysis unavailable' }, 3, budgetState.processed);
    }

    const decision = gapRes.response;
    const currentTree = worktreeRevision(ctx.paths.root, ctx.exclude)?.tree ?? null;
    const currentHead = headSha(ctx.paths.root) ?? null;
    const docsNow=loadGoalsDoc(ctx.paths.goals,{maxBytes:ctx.config.goals.maxGoalsBytes});
    if(planningPolicy(ctx)!==initialPolicy)throw new UsageError('Settings changed during planning. Restart with the current policy.',4);
    if(currentTree!==planTree || currentHead!==planHead || goalsDoc.sha256!==docsNow.sha256 ||
       manifest.sha256!==buildDesignManifest(ctx.paths,ctx.config,docsNow).sha256){
      addEvent(ctx,{type:'goals_changed',message:'Discarded stale proposal after project inputs changed'});
      latestVerifySummary='Prior evidence stale after input change.';
      continue;
    }
    const snapshot=ctx.store.transaction(()=>{
      if(planInputs!==inputRevision(ctx.store,ctx.taskSet))return;
      for (const gs of decision.goalStatuses) {
        ctx.store.updateGoalStatus(gs.id, ctx.taskSet, {
          status: gs.status,
          evidenceSummary: gs.evidence || null,
          remainingSummary: gs.remaining || null,
          lastAssessedCycle: assessmentNum,
        });
      }
      const blockingKeys=openBlockingFindings(ctx.store,ctx.taskSet,ctx.config).map(f=>f.pass_kind+':'+f.finding_key);
      const progress:ProgressVector={
        ...computeProgressVector(ctx.store.listGoals(ctx.taskSet),blockingKeys,ledger.verified.length),
        ...(checkpoints.length?{checkpoints}:{}),
        version:1,policy:initialPolicy,ledger,delivery,itemChanges,verifiedItems:itemChanges?.highWater,noProgress:redirected ? 0 : previousProgress?.noProgress ?? 0,reviewFixes:consecutiveReviewFixCycles,
      };
      const last=previousTask?ctx.store.getTask(previousTask,ctx.taskSet):undefined;
      if(previousProgress){
        const result=evaluateProgress(previousProgress,progress,{targetGoalIds:last?.goalIds,visitedStates:visitedProgressStates});
        if(result.regressedGoals.length || ledger.lost.length || itemChanges?.lost.length){
          const reason=JSON.stringify({goals:result.regressedGoals,lost:ledger.lost,lostItems:itemChanges?.lost});
          addEvent(ctx,{type:'goal_regression',level:'warning',message:'Regression or lost proof '+reason});
          ctx.store.addNote({taskSet:ctx.taskSet,modeScope:'goals',kind:'blocker',category:'blocker',title:'Restore lost evidence',
            runId:ctx.runId,sessionId:gapRes.sessionId,candidate:currentTree,content:reason,importance:3});
        }
        const parkedLast=last && ctx.store.db.prepare("SELECT 1 FROM goal_reassessments WHERE task_set=? AND task_id=? AND phase='parked'").get(ctx.taskSet,last.id);
        if(last && (last.status!=='superseded'||last.summary?.startsWith('Strategy rejected')||parkedLast)){
          const gained=result.improved && !parkedLast;
          progress.noProgress=gained || directed?0:(previousProgress.noProgress ?? 0)+1;
          for(const key of previousProgress.keys ?? []){
            if(gained && (((delivery || itemChanges?.added.length) && !key.startsWith('finding/')) || result.advancedGoals.some(g=>targetsGoal(key,g.id)) || ledger.added.includes(key) ||
              (key.startsWith('finding/') && !openFindings.some(f=>'finding/'+f.finding_key===key))))repeats.delete(key);
          }
          ctx.store.addDecision({taskSet:ctx.taskSet,taskId:last.id,sessionId:gapRes.sessionId,kind:'prediction',
            summary:gained?'Observed progress':'No net progress',rationale:JSON.stringify({
              previous:previousProgress.keys,delivery,items:itemChanges?.added,gained:ledger.added,lost:ledger.lost,advanced:result.advancedGoals,next:decision.decision})});
        }
      }
      const next=decision.nextTask;
      const limits=ctx.config.goals;
      const keys=next?actionKeys(next):[];
      const prevRepeats=Math.max(0,...keys.map(k=>repeats.get(k)??0));
      const fix=next && (next.origin!=='goal_gap' || next.milestone?.route==='repair');
      let refuse='';
      if(next && !finalAssessment){
        if(limits.maxNoProgressCycles>0 && progress.noProgress!>=limits.maxNoProgressCycles)
          refuse='no_measurable_progress: '+progress.noProgress+' tasks without net gains';
        else if(fix && limits.maxReviewFixCycles>0 && (consecutiveReviewFixCycles>=limits.maxReviewFixCycles ||
          (consecutiveReviewFixCycles >= (limits.reviewFixSoftLimit ?? 2) &&
           progress.openBlockingCount >= (previousProgress?.openBlockingCount ?? 0))))
          refuse='maxReviewFixCycles reached. Park this branch for triage.';
        else if(limits.maxSameGapRepeats>0 && prevRepeats>limits.maxSameGapRepeats)
          refuse='maxSameGapRepeats exceeded for '+keys.join(', ');
      }
      if(focus && refuse && !refuse.startsWith('maxReviewFixCycles'))
        progress.progressHold={lastSteering:Math.max(0,...globalSteerRows.map(s=>s.id))};
      const select=next && !refuse && !finalAssessment;
      if(select){
        for(const key of keys)repeats.set(key,(repeats.get(key)??0)+1);
        if(state){
          progress.checkpointAttempt=state.item;
          if(next.milestone?.route==='prerequisite' && checkpoint?.setupRemaining)
            progress.checkpointPrerequisite=true;
          if(directed)state.stalled=0;
        }
        progress.priorReviewFixes=consecutiveReviewFixCycles;
        progress.keys=keys;
        progress.reviewFixes=fix?consecutiveReviewFixCycles+1:0;
      }
      progress.repeat=Object.fromEntries(repeats);
      const row = ctx.store.recordGapAssessment({
        runId: ctx.runId,sessionId:gapRes.sessionId,progressVector:progress,
        taskSet: ctx.taskSet,
        assessmentNum,
        tasksExecuted,
        headSha: currentHead,
        treeSha: currentTree,
        goalsSha256: goalsDoc.sha256,
        designManifestSha256: manifest.sha256,
        decision: decision.decision,
        rationale: decision.rationale,
        goalSnapshot: decision.goalStatuses,
        gaps: decision.gaps,
        lookahead: decision.lookahead,
      });
      const assessmentRowId=row.id;
      const common={assessmentRowId,progress,refuse};
      if(!select || !next){
        if(decision.decision!=='next_task')ctx.store.consumeSteering([...globalSteerRows,...goalSteerRows.flatMap(g=>g.rows)].map(s=>s.id));
        return {...common,selected:undefined};
      }
      const assignedRole=limits.maxSameGapRepeats>0 && prevRepeats>=limits.maxSameGapRepeats ? 'escalation' : next.recommendedRole;
      const taskId = ctx.store.nextDynamicTaskId(ctx.taskSet);
      const cycleNum = tasksExecuted + 1;
      const selectionContext = [
        ...rejections.filter(p=>p.goals.some(g=>next.goalIds.includes(g))||p.keys.some(k=>keys.includes(k))).map(p=>
          'Advisor must reject a renamed retry. Require a materially different hypothesis or test. Retain all obligations and revalidate prior evidence. '+JSON.stringify(p)),
        `Gap Analysis rationale: ${decision.rationale}`,
        checkpoint ? (next.milestone?.route==='repair'
          ? 'Limit the repair to the cited blocking finding. Reject unrelated work even on the affected goals. '
          : 'Stay inside this checkpoint. Reject standalone work on supporting components or claims beyond the specified outcome. ')+JSON.stringify(checkpoint) : '',
        next.milestone ? JSON.stringify(next.milestone) : '',
        `Why highest-value next action: ${next.selectionRationale}`,
        `Alternatives deferred: ${next.alternativesDeferred}`,
        next.dependencies.length ? `Dependencies: ${next.dependencies.join(', ')}` : '',
        next.goalIds.length ? `Targeted goals: ${next.goalIds.join(', ')}` : '',
        next.addressesFindings.length ? `Addressed review findings: ${next.addressesFindings.join(', ')}` : '',
      ].filter(Boolean).join('\n');
      const taskRow = ctx.store.upsertTask({
        id: taskId,
        taskSet: ctx.taskSet,
        modeScope: 'goals',
        origin: next.origin,
        goalIds: next.goalIds,
        specMarkdown: next.specMarkdown,
        selectionContext,
        verifyProfiles: next.verifyProfiles,
        cycleNum,
        gapKey: next.gapKey,
        planningGoalsSha256: goalsDoc.sha256,
        planningDesignSha256: manifest.sha256,
        title: next.title,
        phase: 'Goals',
        sortOrder: cycleNum,
        status: 'pending',
        assignedRole,
      });
      const delivered=[...globalSteerRows,...goalSteerRows.filter(g=>next.goalIds.includes(g.goalId)).flatMap(g=>g.rows)];
      ctx.store.consumeSteering(delivered.map(s=>s.id));
      const handoff:TaskHandoff={
        steeringRevision:steeringRevision(ctx.store,ctx.taskSet),
        version:1,scope:{set:ctx.taskSet,task:taskId,assessment:assessmentRowId,producer:gapRes.sessionId},
        basis:{tree:currentTree,head:currentHead,goals:goalsDoc.sha256,design:manifest.sha256,policy:initialPolicy},
        selected:next,role:assignedRole,requirements:goalsDoc.goals.filter(g=>next.goalIds.includes(g.id))
          .map(g=>({id:g.id,title:g.title,text:g.description,acceptance:g.acceptance,design:g.designRefs})),
        nonGoals:goalsDoc.nonGoals,stop:goalsDoc.stopCriteria,evidence:ledger,
        steering:delivered.map(({id,task_id,note,duration})=>({id,task_id,note,duration})),
        prior:allGoalTasksNow.filter(t=>t.goalIds.some(id=>next.goalIds.includes(id))).map(t=>t.id),
        remaining:{slices:taskCapacity(ctx.config).sessions,tasks:maxTasks>0?maxTasks-tasksExecuted:null},
      };
      saveHandoff(ctx.store,handoff);
      ctx.store.updateGapAssessment(assessmentRowId,{selected_task_id:taskId});
      return {...common,selected:{taskId,cycleNum,taskRow,selectionContext,assignedRole,handoff}};
    });
    if(!snapshot){
      addEvent(ctx,{type:'status',message:'Steering, evidence or findings changed during planning. Reassessing.'});
      continue;
    }
    const {assessmentRowId,progress}=snapshot;
    previousProgress=progress;
    previousTask=snapshot.selected?.taskId ?? null;
    previousOptions=JSON.stringify(decision.lookahead);
    visitedProgressStates.add(progressStateKey(progress));
    activeGoals = ctx.store.listGoals(ctx.taskSet);
    addEvent(ctx, {
      type: 'gap_analysis',
      message: `Assessment #${assessmentNum}: ${decision.decision}${decision.nextTask ? ` -> "${decision.nextTask.title}" (${decision.nextTask.origin})` : ''} — ${squash(decision.rationale, 180)}`,
    });
    const milestone=decision.nextTask?.milestone;
    if(focus && milestone && snapshot.selected){
      const destination=checkpoint?'checkpoint '+focus.item+' · '+milestone.route+' → '+milestone.outcome:
        'focus '+focus.item+' · route '+milestone.route;
      ctx.log.info(`${snapshot.selected.taskId} · ${destination} · ${squash(milestone.impact,180)} · Expected: ${squash(milestone.observable,180)} · ${focus.blockers.length} open blockers`);
    }
    await slackNotify(ctx, 'gapAnalysis', `Gap analysis #${assessmentNum}: ${decision.decision}`, [decision.rationale]);

    const afterPlan = quitAtBoundary(ctx, budgetState.processed, snapshot.selected?.taskId);
    if (afterPlan) return afterPlan;

    // ── Branch 1: BLOCKED ────────────────────────────────────────────────────
    if (decision.decision === 'blocked') {
      const baseReason = decision.blockReason || decision.rationale;
      const reason = decision.resumeInstructions
        ? `${baseReason} (resume: ${decision.resumeInstructions})`
        : baseReason;
      ctx.store.addDecision({ taskSet: ctx.taskSet, kind: 'gap_decision', summary: `Gap Analysis returned BLOCKED (${decision.blockScope ?? 'global'})`, rationale: squash(reason, 500) });
      addEvent(ctx, { type: 'blocked', level: 'error', message: `Goal run blocked by Gap Analysis: ${squash(reason, 300)}` });
      await slackNotify(ctx, 'taskBlocked', 'Goal run blocked', [reason]);
      if(rejections.length || rules.some(r=>r.waitFor)){
        return {exitCode:0,status:'paused',processed:budgetState.processed,reason,review:{gate:'Milestone progress',
          peers:calibrationReady?[]:activePeers(),
          detail:rejections.map(a=>a.task+' '+a.reason+' Resume when '+a.resume).join('\n')}};
      }
      return { exitCode: 2, status: 'error', processed: budgetState.processed, reason };
    }

    // ── Branch 2: GOALS_MET -> Multi-Gate Stop Protocol ──────────────────────
    if (decision.decision === 'goals_met') {
      if(!calibrationReady)return {exitCode:0,status:'paused',processed:budgetState.processed,
        review:{gate:'Calibration'},reason:'Missing verified calibration item '+calibration?.item};
      if(progress.itemChanges?.lost.length)return {exitCode:0,status:'paused',processed:budgetState.processed,
        reason:'Restore lost verified items before sign-off: '+progress.itemChanges.lost.slice(0,8).join(', ')};
      if((ctx.config.goals.maxStopAttemptsPerRun>0 && totalStopAttempts>=ctx.config.goals.maxStopAttemptsPerRun)
        ||(ctx.config.goals.maxConsecutiveStopAttempts>0 && consecutiveStopAttempts>=ctx.config.goals.maxConsecutiveStopAttempts))
        return {exitCode:2,status:'error',processed:budgetState.processed,reason:'Recovered stop attempt limit. New evidence required.'};
      let stopRes;
      try {
        stopRes = await runStopProtocol({
          ctx,
          runner,
          assessmentId: assessmentRowId,
          cycleNum: Math.max(1, tasksExecuted),
          tasksExecuted,
          maxCycles: effectiveMaxCycles,
          goalsDoc,
          designSha256: manifest.sha256,
          designContext: currentDesignContext(ctx.config.goals.stopAuditRole),
          activeGoals,
          assessment: decision,
          goalSetBaseSha: goalSetState.base_sha,
          completedTasks: ctx.store
            .listTasks(ctx.taskSet, { modeScope: 'goals' })
            .filter((t) => !t.parent_id && ['done', 'accepted'].includes(t.status)),
        });
      } catch (e) {
        if (!(e instanceof StaleDecision)) throw e;
        return haltResult(ctx, { category: 'review_unavailable', reason: e.message }, 3, budgetState.processed);
      }
      progress.captureHash=stopRes.captureHash;
      progress.ledger=gateLedger(ctx.store,ctx.taskSet,goalsDoc,manifest.sha256,currentTree,ledger.baseline);
      progress.passingGatesCount=progress.ledger.verified.length;
      if (stopRes.verifySummary) {
        latestVerifySummary = `After stop verification (assessment #${assessmentNum}, status=${stopRes.verifyStatus}):\n${stopRes.verifySummary}`;
      }
      // The standard pending transition has already committed atomically.
      // A halted dispute must retain the recovery snapshot written before the audit.
      if(!pilot && stopRes.outcome==='blocked' && stopRes.pendingApprovals?.length)
        return {exitCode:0,status:'paused',processed:budgetState.processed,reason:stopRes.reason,
          review:{gate:'Final approval',tree:currentTree??undefined,hash:stopRes.captureHash,
            checks:'Verification '+stopRes.verifyStatus+' · '+stopRes.passingGatesCount+' checks passed · Advisor '+stopRes.stopAuditVerdict}};
      ctx.store.updateGapAssessment(assessmentRowId, {
        verify_status: stopRes.ownerReview || stopRes.pendingApprovals?.length ? "pending_human" : stopRes.verifyStatus,
        ...(stopRes.outcome==='halted'?{}:{progress_vector_json:JSON.stringify(progress)}),
        ...(stopRes.stopAuditVerdict ? { stop_audit_verdict: stopRes.stopAuditVerdict } : {}),
        ...(stopRes.stopAuditFeedback ? { stop_audit_feedback: stopRes.stopAuditFeedback } : {}),
      });

      if (stopRes.outcome === 'approved') {
        ctx.store.retireNotes(ctx.taskSet,'pending-approval');
        return { exitCode: 0, status: 'done', processed: budgetState.processed, reason: stopRes.reason };
      }
      if (stopRes.outcome === 'halted') {
        return haltResult(ctx, stopRes.halt!, 3, budgetState.processed);
      }
      if (stopRes.outcome === 'blocked') {
        if(stopRes.ownerReview)return {exitCode:0,status:'paused',processed:budgetState.processed,
          review:{gate:'Art dispute',pass:stopRes.ownerPassId},reason:stopRes.reason};
        if(stopRes.pendingApprovals?.length && (stopRes.stopAuditVerdict==='APPROVED' || stopRes.stopAuditVerdict==='SKIPPED_BY_CONFIG'))
          return {exitCode:0,status:'paused',processed:budgetState.processed,reason:stopRes.reason};
        addEvent(ctx, { type: 'blocked', level: 'error', message: stopRes.reason });
        return { exitCode: 2, status: 'error', processed: budgetState.processed, reason: stopRes.reason };
      }

      // Downgraded GOALS_MET -> CONTINUE: enforce independent stop-attempt ceilings!
      consecutiveStopAttempts += 1;
      totalStopAttempts += 1;
      if (stopRes.advisorRejected) stopRejections += 1;

      if (ctx.config.goals.maxStopRejections > 0 && stopRejections > ctx.config.goals.maxStopRejections) {
        const msg = `Advisor Stop Audit rejected GOALS_MET ${stopRejections} time(s) (exceeded maxStopRejections=${ctx.config.goals.maxStopRejections}): ${stopRes.reason}`;
        addEvent(ctx, { type: 'blocked', level: 'error', message: msg });
        return { exitCode: 2, status: 'error', processed: budgetState.processed, reason: msg };
      }
      if (ctx.config.goals.maxConsecutiveStopAttempts > 0 && consecutiveStopAttempts >= ctx.config.goals.maxConsecutiveStopAttempts) {
        const msg = `maxConsecutiveStopAttempts (${ctx.config.goals.maxConsecutiveStopAttempts}) reached without an intervening task: ${stopRes.reason}`;
        addEvent(ctx, { type: 'blocked', level: 'error', message: msg });
        return { exitCode: 2, status: 'error', processed: budgetState.processed, reason: msg };
      }
      if (ctx.config.goals.maxStopAttemptsPerRun > 0 && totalStopAttempts >= ctx.config.goals.maxStopAttemptsPerRun) {
        const msg = `maxStopAttemptsPerRun (${ctx.config.goals.maxStopAttemptsPerRun}) reached: ${stopRes.reason}`;
        addEvent(ctx, { type: 'blocked', level: 'error', message: msg });
        return { exitCode: 2, status: 'error', processed: budgetState.processed, reason: msg };
      }
      if (finalAssessment) {
        const msg = `final stop verification after last permitted task (${tasksExecuted}) did not pass: ${stopRes.reason}`;
        return ctx.config.goals.onMaxCycles === 'pause'
          ? { exitCode: 0, status: 'paused', processed: budgetState.processed, reason: msg }
          : { exitCode: 2, status: 'error', processed: budgetState.processed, reason: msg };
      }
      addEvent(ctx, { type: 'status', level: 'warning', message: `GOALS_MET downgraded to CONTINUE (attempt ${consecutiveStopAttempts}/${ctx.config.goals.maxConsecutiveStopAttempts}): ${squash(stopRes.reason, 220)}` });
      continue;
    }

    // ── Branch 3: NEXT_TASK ──────────────────────────────────────────────────
    if(snapshot.refuse){
      if(focus && !snapshot.refuse.startsWith('maxReviewFixCycles')){
        return {exitCode:0,status:'paused',processed:budgetState.processed,
          review:{gate:'Milestone progress',tree:planTree,peers:activePeers(),detail:decision.nextTask?.milestone?.observable,checks:latestVerifySummary},
          reason:'Human review required for '+focus.item+'. '+snapshot.refuse+'. Inspect the last outcome and steer a different approach before resuming.'};
      }
      if(snapshot.refuse.startsWith('maxReviewFixCycles'))return {exitCode:0,status:'paused',
        processed:budgetState.processed,review:{gate:'Review repairs',tree:planTree},reason:'Human review required. '+snapshot.refuse};
      addEvent(ctx,{type:'blocked',level:'error',message:snapshot.refuse});
      return {exitCode:2,status:'error',processed:budgetState.processed,reason:snapshot.refuse};
    }

    // Task execution caps (checked AFTER the mandatory final Gap Assessment!).
    if (effectiveMaxCycles > 0 && tasksExecuted >= effectiveMaxCycles) {
      const msg = `goals.maxCycles (${effectiveMaxCycles}) exhausted with unmet work remaining: ${decision.nextTask?.title ?? decision.rationale}`;
      addEvent(ctx, { type: ctx.config.goals.onMaxCycles === 'pause' ? 'status' : 'blocked', level: ctx.config.goals.onMaxCycles === 'pause' ? 'warning' : 'error', message: msg });
      return ctx.config.goals.onMaxCycles === 'pause'
        ? { exitCode: 0, status: 'paused', processed: budgetState.processed, reason: msg }
        : { exitCode: 2, status: 'error', processed: budgetState.processed, reason: msg };
    }
    if (maxTasks > 0 && tasksExecuted >= maxTasks) {
      return { exitCode: 0, status: 'paused', processed: budgetState.processed, reason: `maxTasksPerRun (${maxTasks}) reached` };
    }

    const next = decision.nextTask!;
    const {taskId,taskRow,cycleNum,selectionContext,assignedRole,handoff}=snapshot.selected!;
    ctx.taskBodies.set(taskId,taskInput(handoff));
    try {
      const archiveDir = join(ctx.paths.runs, 'tasks');
      ensureDir(archiveDir);
      const selectionBlock = [
        `## Selection Rationale\n${next.selectionRationale}`,
        `## Alternatives Deferred\n${next.alternativesDeferred}`,
        next.dependencies.length ? `## Dependencies\n${next.dependencies.map((d) => `- ${d}`).join('\n')}` : '',
      ].filter(Boolean).join('\n\n');
      const header = `---\nid: ${taskId}\norigin: ${next.origin}\ngoals: [${next.goalIds.join(', ')}]\ngapKey: ${next.gapKey}\nrole: ${assignedRole}\ncycle: ${cycleNum}\n---\n# ${taskId} — ${next.title}\n\n`;
      atomicWriteSync(join(archiveDir, `${taskId}.md`), `${header}${selectionBlock}\n\n${next.specMarkdown}\n`);
    } catch { /* non-fatal archive write */ }

    const dynTask = toDynamicTaskObject(taskRow);
    const verifyPlan = resolveGoalVerifyPlan(ctx.config, ctx.paths.root, { goalsDoc, verifyProfiles: next.verifyProfiles });

    ctx.store.updateRun(ctx.runId, { current_task_id: taskId });
    await slackNotify(ctx, 'taskStart', `Starting ${taskId} — ${next.title}`, [`origin=${next.origin}`, `goals=${next.goalIds.join(',') || '-'}`], taskId);

    const treeBeforeTask = worktreeRevision(ctx.paths.root, ctx.exclude)?.tree;
    const finalDocs=loadGoalsDoc(ctx.paths.goals,{maxBytes:ctx.config.goals.maxGoalsBytes});
    if(treeBeforeTask!==handoff.basis.tree || planningPolicy(ctx)!==initialPolicy || finalDocs.sha256!==handoff.basis.goals ||
        buildDesignManifest(ctx.paths,ctx.config,finalDocs).sha256!==handoff.basis.design ||
        steeringRevision(ctx.store,ctx.taskSet)!==handoff.steeringRevision){
      previousProgress=discardSelection(ctx.store,handoff,'Inputs changed between selection and dispatch');
      previousTask=null;
      continue;
    }
    const outcome = await runTask(ctx, dynTask, {
      preReviewMode: ctx.config.goals.preReviewMode,
      verifyPlan,
      suggestedChecks: next.suggestedChecks,
      selectionContext,
      onFinalizeInTx: (info) => {
        const changed = changedFilesSince(ctx.paths.root, info.baseSha, ctx.exclude);
        const completedCount = ctx.store.listTasks(ctx.taskSet, { modeScope: 'goals' }).filter((t) => !t.parent_id && ['done', 'accepted'].includes(t.status)).length;
        enqueuePostTaskReviewsInTx({
          store: ctx.store,
          config: ctx.config,
          runId: ctx.runId,
          taskSet: ctx.taskSet,
          cycleNum,
          tasksCompletedCount: completedCount,
          sourceTaskId: taskId,
          baseSha: info.baseSha,
          reviewedTreeSha: info.nonProtectedTreeSha,
          goalsSha256: goalsDoc.sha256,
          designManifestSha256: manifest.sha256,
          changedFiles: changed,
          targetGoalIds: next.goalIds,
          activeGoals,
        });
      },
    });

    if (outcome.verifySummary) {
      latestVerifySummary = `After ${taskId} (${outcome.kind}${outcome.nonProtectedTreeSha ? `, tree ${outcome.nonProtectedTreeSha.slice(0, 10)}` : ''}):\n${outcome.verifySummary}`;
    }

    const terminal = await finalizeTaskOutcome(ctx, dynTask, outcome, budgetState);
    if (terminal) return terminal;

    // Count ALL executed tasks (done, blocked, failed, plus resumed tasks) toward both maxCycles and maxTasks!
    tasksExecuted = budgetState.processed;
    consecutiveStopAttempts = 0;
    if (outcome.kind === 'done') {


      // Immediate post-commit visited-tree oscillation detection (A -> B -> A revert).
      // A clean/no-op task (`landedTree === treeBeforeTask`) is not an A->B->A revert; unproductive
      // no-op loops are bounded by post-assessment `maxNoProgressCycles` and `maxSameGapRepeats`.
      const landedTree = outcome.nonProtectedTreeSha;
      if (landedTree) {
        if (treeBeforeTask && landedTree !== treeBeforeTask && visitedTrees.has(landedTree)) {
          const msg = `oscillation_detected: task ${taskId} reverted to non-protected tree ${landedTree.slice(0, 12)} already visited in an earlier cycle`;
          addEvent(ctx, { taskId, type: 'blocked', level: 'error', message: msg });
          return { exitCode: 2, status: 'error', processed: budgetState.processed, reason: msg };
        }
        // Record this candidate at the next assessment, after durable review.
      }

      // Execute the atomically-enqueued post-task Code Review & Art Pass before the next Gap Analysis.
      const revHalt = await drainPendingReviews();
      if (revHalt) return revHalt;
    }
  }
}
