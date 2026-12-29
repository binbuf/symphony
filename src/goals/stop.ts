import {inspectCaptures} from '../captures.js';
import {adjudicate,consume,actionable,requestClaims} from '../advisor/adjudication.js';
import {document,observations,requirements} from '../advisor/evidence.js';
import {dueAudit} from '../pilot/stop.js';
import { parsePilotAudit,auditInstructions } from '../pilot/audit.js';
import { captureInputs } from '../media.js';
import { digest } from '../pilot/evidence.js';
import { runControl, verdictOf } from '../control-response.js';
import { configRevision, evaluateAcceptance, type AcceptanceDecision } from '../acceptance.js';
import type { AdvisorSessionRunner } from '../advisor/index.js';
import type { Config } from '../config.js';
import {
  changedFilesSince,
  commitTreeRevision,
  git,
  nonProtectedDirtyFiles,
  worktreeRevision,
} from '../git.js';
import type { Logger } from '../logger.js';
import type { Paths } from '../paths.js';
import { addEvent, evidenceMode, quitAtBoundary, slackNotify, type SharedRunCtx } from '../ralph/executor.js';
import { OperatorStop } from '../quit.js';
import type { GoalRow, ReviewPassRow, SymphonyStore, TaskRow } from '../store/index.js';
import type { Task } from '../tasks.js';
import { nowIso, squash } from '../util.js';
import { runCheck } from '../pilot/snapshot.js';
import { runContractChecks, stageStop,recordAudit,resumeStop } from '../pilot/stop.js';
import { buildDesignManifest, renderDesignContext } from './design.js';
import type { GapAnalysisResponse } from './gap.js';
import { GLOBAL_ACCEPTANCE_SCOPE_ID, loadGoalsDoc, type ParsedGoalsDoc } from './parser.js';
import { executeReviewPass, isArtPassApplicable, openBlockingFindings } from './review.js';
import { hasDeterministicStopVerification, resolveGoalVerifyPlan } from './verify.js';

export type StopAuditVerdict = 'APPROVED' | 'NEEDS_WORK' | 'BLOCKED';

export function parseStopAuditVerdict(text: string): { verdict: StopAuditVerdict | undefined; feedback: string } {
  const parsed = verdictOf(text, ['APPROVED', 'NEEDS_WORK', 'NEEDS_CHANGES', 'BLOCKED']);
  return { verdict: parsed?.verdict === 'NEEDS_CHANGES' ? 'NEEDS_WORK' : parsed?.verdict, feedback: parsed?.feedback || text.trim() };
}

export interface PendingHumanApprovalItem {
  scopeId: string;
  criterionId: string;
  text: string;
  approver?: string;
  command: string;
  detail: string;
}

export interface StopProtocolResult {
  outcome: 'approved' | 'continue' | 'blocked' | 'halted';
  reason: string;
  ownerReview?:boolean;
  ownerPassId?:number;
  captureHash?:string;
  verifyStatus: 'pass' | 'fail' | 'unconfigured_allowed' | 'not_run';
  verifySummary?: string;
  stopAuditVerdict?: 'APPROVED' | 'NEEDS_WORK' | 'BLOCKED' | 'SKIPPED_BY_CONFIG';
  stopAuditFeedback?: string;
  advisorRejected?: boolean;
  passingGatesCount: number;
  approvedTreeSha?: string;
  pendingApprovals?: PendingHumanApprovalItem[];
  halt?: { category: string; reason: string };
}

function quoteCliArg(value: string): string {
  return /\s|["']/.test(value) ? JSON.stringify(value) : value;
}

/** Preserve `--mode goals`, `--set`, `--goals`, `--config` overrides in generated CLI commands. */
export function formatGoalCliFlags(ctx: Pick<SharedRunCtx,'taskSet'|'cli'>, opts: { includeMode?: boolean } = {}): string {
  const parts: string[] = [];
  if (opts.includeMode) parts.push('--mode goals');
  if (ctx.taskSet && ctx.taskSet !== 'default') parts.push(`--set ${quoteCliArg(ctx.taskSet)}`);
  if (ctx.cli?.goalsPath) parts.push(`--goals ${quoteCliArg(ctx.cli.goalsPath)}`);
  if (ctx.cli?.configPath) parts.push(`--config ${quoteCliArg(ctx.cli.configPath)}`);
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function trackedRepoFiles(root: string): string[] | undefined {
  const r = git(root, ['ls-files']);
  if (r.code !== 0) return undefined;
  return r.stdout ? r.stdout.split('\n').filter(Boolean).map((f) => f.replace(/\\/g, '/')) : [];
}

function syntheticGateTask(id: string, title: string): Task {
  return { id, num: 0, title, phase: 'Goals', order: 0, meta: {} };
}

function stopReviewPolicies(config: Config, media?: ReturnType<typeof captureInputs> & {captureHash?:string}) {
  const policy = 'review-v1:' + configRevision(config);
  const { codeReview, artPass } = config.goals;
  const captures = media?.captureHash ? ':captures-v1:'+media.captureHash : media
    ? ':media-v1:' + digest(JSON.stringify(media.delivery.map((a) => [a.artifactId, a.sha256])))
    : '';
  return {
    code_review: codeReview.enabled && codeReview.cadence !== 'off' ? policy : undefined,
    art_pass: artPass.enabled && artPass.cadence !== 'off' ? policy + captures : undefined,
  };
}

export function recordPendingStop(store:SymphonyStore,taskSet:string,assessment:number,handoff:string,
    verdict:'APPROVED'|'SKIPPED_BY_CONFIG',feedback:string,captureHash?:string,decisionId?:string,revalidate?:()=>void){
  store.transaction(()=>{
    revalidate?.();
    consume(store,decisionId);
    store.retireNotes(taskSet,'pending-approval');
    store.addNote({modeScope:'goals',taskSet,category:'handoff',evidenceRef:'pending-approval',
      title:'Pending human approvals',content:handoff,tags:['pending_human','stop_gate'],importance:3});
    const saved=store.db.prepare(`UPDATE gap_assessments SET verify_status='pending_human',stop_audit_verdict=?,
      stop_audit_feedback=?,progress_vector_json=json_set(coalesce(progress_vector_json,'{}'),'$.captureHash',?)
      WHERE id=? AND task_set=?`).run(verdict,feedback,captureHash??null,assessment,taskSet);
    if(!saved.changes)throw Error('Missing assessment for human approval');
  });
}

// Both the inline gate and recovery of an audit_due stop enter here.
export async function decideStop(
  ctx: SharedRunCtx,
  runner: AdvisorSessionRunner,
  assessment: number,
  prompt: string,
  target?: string,
  policies?: ReturnType<typeof stopReviewPolicies>,
) {
  const { store, config, paths, taskSet: set } = ctx;
  const w = paths.pilot;
  const refs = w?.authorized?.().scenarios.map((s) => s.scopeId + '/' + s.scenarioId);
  const parse = (s: string) => (refs ? parsePilotAudit(s, refs) : parseStopAuditVerdict(s));
  const validate = (s: string) =>
    parse(s)?.verdict ? undefined : 'Expected valid stop verdict and full scenario coverage on pilot approval';
  const request = {
    kind: 'goal_stop_audit' as const,
    role: config.goals.stopAuditRole,
    prompt,
    taskId: 'goal_stop_audit',
    timeoutMin: config.goals.timeoutMin,
  };
  const doc = loadGoalsDoc(paths.goals, { maxBytes: config.goals.maxGoalsBytes });
  const tree = worktreeRevision(paths.root, ctx.exclude)?.tree;
  const design = buildDesignManifest(paths, config, doc).sha256;
  const scopes = [GLOBAL_ACCEPTANCE_SCOPE_ID, ...doc.goals.map((g) => g.id)];
  const binding = () => ({
    assessment,
    target,
    tree,
    design,
    goals: doc.sha256,
    policy: [config.goals, config.verify],
    history: ['tasks', 'review_passes', 'review_findings', 'gate_results', 'goals', 'approvals'].map((table) =>
      digest(
        JSON.stringify(store.db.prepare('SELECT * FROM ' + table + ' WHERE task_set=? ORDER BY rowid').all(set)),
      ),
    ),
  });
  const initial = digest(JSON.stringify(binding()));
  const current = () =>
    !!tree &&
    digest(JSON.stringify(binding())) === initial &&
    worktreeRevision(paths.root, ctx.exclude)?.tree === tree &&
    loadGoalsDoc(paths.goals, { maxBytes: config.goals.maxGoalsBytes }).sha256 === doc.sha256 &&
    buildDesignManifest(paths, config, doc).sha256 === design &&
    (!w || dueAudit(w)?.digest === target);
  // Resume uses only the captures in the verified stop snapshot.
  function reviewPolicies() {
    if (!policies) {
      const due = w && config.goals.artPass.requiredModalities?.length ? dueAudit(w) : undefined;
      const saved=!w && store.db.prepare("SELECT json_extract(progress_vector_json,'$.stopSnapshot.captureHash') AS hash FROM gap_assessments WHERE id=? AND task_set=?").get(assessment,set);
      policies = stopReviewPolicies(
        config,
        w && due ? captureInputs(w, JSON.parse(due.snapshot).input.attempts) :
          saved && saved.hash ? {captureHash:String(saved.hash),delivery:[],measures:[]} : undefined,
      );
    }
    return policies;
  }
  const result = await adjudicate(
    {
      store,
      config,
      set,
      gate: 'goal_stop_audit',
      subject: String(assessment),
      stopDigest: target,
      cli: ctx.cli,
      env: ctx.env,
      binding,
      current,
      manifest: () => [
        document('goals', doc.raw),
        document('audit-input', prompt),
        ...requirements(doc.raw, doc.sha256, scopes.slice(1)),
        ...observations({
          store,
          set,
          tree: tree ?? '',
          goals: doc.sha256,
          design,
          scopes,
          pilot: w,
          reviewPolicies: reviewPolicies(),
        }),
      ],
      claims: (t) => actionable(t, ['NEEDS_WORK', 'NEEDS_CHANGES']),
      validate,
    },
    runner,
    request,
    () => runControl(runner, request, validate),
  );
  if (!result.ok) return { result };
  const parsed = parse(result.text)!;
  if (!parsed.verdict) throw Error('Invalid stop audit');
  const verdict = parsed.verdict,
    feedback = parsed.feedback;
  result.revalidate?.();
  if ((w && target) || verdict !== 'APPROVED') {
    store.transaction(() => {
      result.revalidate?.();
      consume(store, result.decision);
      if (w && target) recordAudit(w, target, verdict, feedback);
      else store.updateGapAssessment(assessment, { stop_audit_verdict: verdict, stop_audit_feedback: feedback });
      if (verdict === 'NEEDS_WORK') {
        store.addNote({
          modeScope: 'goals',
          taskSet: set,
          category: 'stop_rejection',
          title: 'Advisor Stop Audit rejected GOALS_MET',
          content: feedback,
          tags: ['advisor', 'goal_stop_audit'],
          importance: 3,
        });
        store.addDecision({
          taskSet: set,
          kind: 'goal_stop',
          summary: 'Advisor Stop Audit returned NEEDS_WORK',
          rationale: squash(feedback, 500),
          affectedTasks: doc.goals.map((g) => g.id),
        });
      }
    });
  }
  return { result, verdict, feedback, tree, current };
}

/**
 * Multi-Gate "Good Enough" Stop Protocol:
 * 1. Scorecard, drift & clean non-protected worktree pre-check.
 * 2. Human-authored baseline verify + GOALS.md version:2 JSON acceptance gates
 *    (strictly skipping unmet/partial/deferred optional goals; checking claimed-met optional goals;
 *    enforcing `requireVerificationOnStop`; binding human approvals to all 4 hashes).
 * 3. Durable Code Review & Art Pass coverage on exact `(nonProtectedTreeSha, goalsSha256, designManifestSha256)`.
 * 4. Independent Two-Key Advisor Stop Audit (or explicit `SKIPPED_BY_CONFIG`) + final drift check.
 */
export async function runStopProtocol(opts: {
  ctx: SharedRunCtx;
  runner: AdvisorSessionRunner;
  assessmentId: number;
  cycleNum: number;
  tasksExecuted: number;
  maxCycles: number;
  goalsDoc: ParsedGoalsDoc;
  designSha256: string;
  designContext: string;
  activeGoals: GoalRow[];
  assessment: GapAnalysisResponse;
  goalSetBaseSha: string;
  completedTasks: TaskRow[];
}): Promise<StopProtocolResult> {
  const { ctx, goalsDoc, designSha256, activeGoals, assessment, goalSetBaseSha } = opts;
  const { store, config, paths, taskSet } = ctx;
  let passingGatesCount = 0;
  // An operator pause must never be interpreted as evidence for GOALS_MET
  // or as a rejected audit. Finish the current gate before yielding.
  const boundary = () => {
    if (quitAtBoundary(ctx, opts.tasksExecuted)) throw new OperatorStop('boundary');
  };

  // ── Gate 1: Scorecard, drift & clean non-protected worktree pre-check ───────
  const liveGoals = loadGoalsDoc(paths.goals, { maxBytes: config.goals.maxGoalsBytes });
  const liveManifest = buildDesignManifest(paths, config, liveGoals);
  if (liveGoals.sha256 !== goalsDoc.sha256 || liveManifest.sha256 !== designSha256) {
    return {
      outcome: 'continue',
      reason: 'GOALS.md or docs/design/** changed since Gap Analysis; invalidating pending GOALS_MET',
      verifyStatus: 'not_run',
      passingGatesCount,
    };
  }

  // Re-verify 1:1 bijection and every active `must` goal === 'met' with non-empty evidence.
  const statusById = new Map(assessment.goalStatuses.map((g) => [g.id, g]));
  for (const g of activeGoals) {
    const entry = statusById.get(g.id);
    if (!entry) {
      return { outcome: 'continue', reason: `missing assessment for active goal ${g.id}`, verifyStatus: 'not_run', passingGatesCount };
    }
    if (g.priority === 'must' && (entry.status !== 'met' || !entry.evidence.trim())) {
      return { outcome: 'continue', reason: `mandatory goal ${g.id} is "${entry.status}" without verified met evidence`, verifyStatus: 'not_run', passingGatesCount };
    }
  }

  const dirtyNonProtected = nonProtectedDirtyFiles(paths.root, ctx.protectedPaths);
  if (dirtyNonProtected.length) {
    return {
      outcome: 'blocked',
      reason: `cannot confirm GOALS_MET with dirty non-protected worktree files: ${dirtyNonProtected.slice(0, 8).join(', ')}`,
      verifyStatus: 'not_run',
      passingGatesCount,
    };
  }

  const nonProtectedRev = worktreeRevision(paths.root, ctx.exclude);
  const commitRev = commitTreeRevision(paths.root, ctx.protectedPaths);
  if (!nonProtectedRev || !commitRev) {
    return {
      outcome: 'halted',
      reason: 'could not compute repository tree hashes for stop verification',
      verifyStatus: 'not_run',
      passingGatesCount,
      halt: { category: 'git', reason: 'could not compute repository tree hashes for stop verification' },
    };
  }
  const nonProtectedTreeSha = nonProtectedRev.tree;
  const commitTreeSha = commitRev.tree;

  // ── Gate 2: Human-authored verify + GOALS.md version:2 JSON acceptance gates ─
  // Profiles are enduring obligations for completed work under the current requirements.
  const profiles = store.listTasks(taskSet, { modeScope: 'goals' })
    .filter(t => ['accepted', 'done'].includes(t.status) && t.planning_goals_sha256 === goalsDoc.sha256)
    .flatMap(t => t.verifyProfiles);
  let verifyPlan;
  try {
    verifyPlan = resolveGoalVerifyPlan(config, paths.root, { goalsDoc, verifyProfiles: profiles });
  } catch (error) {
    return { outcome: 'blocked', reason: (error as Error).message, verifyStatus: 'fail', passingGatesCount };
  }
  const hasDetCheck = hasDeterministicStopVerification(verifyPlan, goalsDoc);
  let verifyStatus: StopProtocolResult['verifyStatus'] = 'pass';

  if (!hasDetCheck) {
    if (config.goals.requireVerificationOnStop) {
      if (config.verify.infer && (opts.maxCycles === 0 || opts.tasksExecuted < opts.maxCycles)) {
        const msg = 'No human-authored verify command, package.json test script, or deterministic GOALS.md acceptance gate exists yet; add a runnable test command or configure verify.command before GOALS_MET.';
        store.addNote({modeScope:'goals',
          taskSet,
          category: 'verify_tip',
          title: 'Missing deterministic verification for GOALS_MET',
          content: msg,
          tags: ['stop_gate', 'verify'],
          importance: 3,
        });
        return { outcome: 'continue', reason: msg, verifyStatus: 'fail', passingGatesCount };
      }
      return {
        outcome: 'blocked',
        reason: 'cannot confirm GOALS_MET without a deterministic verify command or acceptance gate; configure verify.command, add a test script, or explicitly set goals.requireVerificationOnStop: false',
        verifyStatus: 'fail',
        passingGatesCount,
      };
    }
    verifyStatus = 'unconfigured_allowed';
  }

  // Recheck the baseline and all enduring profiles on the same candidate.
  let qualifyingDeterministicPasses = 0;
  const verifyLogs: string[] = [];
  const attempts:string[]=[];
  for (const step of verifyPlan.all) {
    boundary();
    const res = await runCheck(paths, step.command, Math.max(1000, Math.round(step.timeoutMin * 60_000)),
      {signal:ctx.signal,exclude:ctx.exclude,scenario:'stop',criterion:step.label,expectedTree:nonProtectedTreeSha});
    if (paths.pilot && res.code===null) return {outcome:'blocked',reason:'Stop check inconclusive: '+res.output,verifyStatus:'fail',passingGatesCount};
    if(res.attempt) attempts.push(res.attempt);
    if (worktreeRevision(paths.root, ctx.exclude)?.tree !== nonProtectedTreeSha) {
      return { outcome: 'continue', reason: 'candidate drifted during ' + step.label, verifyStatus: 'fail', passingGatesCount };
    }
    verifyLogs.push(`[${step.label}] ${step.command}: ${res.ok ? 'pass' : `fail (exit ${res.code ?? 'none'})`}`);
    if (!res.ok) {
      const detail = `Stop verification failed on "${step.command}" (exit ${res.code ?? 'none'}): ${squash(res.output, 400)}`;
      store.addNote({modeScope:'goals',
        taskSet,
        category: 'blocker',
        title: `Stop verify failed: ${step.label}`,
        content: detail,
        tags: ['stop_gate', 'verify'],
        importance: 3,
      });
      return { outcome: 'continue', reason: detail, verifyStatus: 'fail', verifySummary: verifyLogs.join('\n'), passingGatesCount };
    }
    passingGatesCount += 1;
    qualifyingDeterministicPasses += 1;
  }

  // Evaluate GOALS.md version:2 JSON acceptance specs:
  // - __goals_global__: always blocking
  // - must goals: always blocking
  // - should/nice goals: skipped when unmet/partial/deferred; evaluated when claimed `met`
  // Collect ALL pending human approvals across every evaluated scope so the operator receives
  // one complete approval checklist instead of N stop-start interruptions.
  const runVerifyFn = (cmd: string, timeoutMs: number, env?: Record<string, string>) =>
    runCheck(paths,cmd,timeoutMs,{signal:ctx.signal,exclude:ctx.exclude,scenario:'stop',criterion:'acceptance',expectedTree:nonProtectedTreeSha},env);
  const captureFailure=(detail:string):StopProtocolResult=>{
    const reason='Generate or refresh '+config.goals.artPass.captureManifest+' and its evidence for tree '+nonProtectedTreeSha+'. '+detail;
    store.transaction(()=>{
      store.retireNotes(taskSet,'stop-captures','invalidated');
      store.addNote({modeScope:'goals',taskSet,runId:ctx.runId,category:'blocker',kind:'blocker',
        title:'Final capture package needs repair',content:reason,tags:['stop_gate','captures'],
        evidenceRef:'stop-captures',candidate:nonProtectedTreeSha,importance:3});
    });
    return {outcome:'continue',reason,verifyStatus:'fail',verifySummary:reason,passingGatesCount};
  };
  const inspection=inspectCaptures(paths.root,config,nonProtectedTreeSha);
  if(!inspection.ok)return captureFailure(inspection.detail);
  const captures=inspection.captures;
  if(captures)store.retireNotes(taskSet,'stop-captures');
  const gateSummaries: string[] = [];
  const pendingApprovals: PendingHumanApprovalItem[] = [];

  let incompleteCheck = false;
  const evalSpec = async (
    scopeId: string,
    title: string,
    spec: NonNullable<ParsedGoalsDoc['globalAcceptance']>,
    optsSpec: { countsForStopVerification: boolean },
  ): Promise<{ ok: boolean; pendingItems: PendingHumanApprovalItem[]; reason?: string }> => {
    boundary();
    const ev = await evaluateAcceptance({
      signal: ctx.signal,
      paths,
      task: syntheticGateTask(scopeId, title),captureHash:captures?.captureHash,
      spec,
      config,
      taskBaseSha: goalSetBaseSha,
      revision: nonProtectedRev,
      log: ctx.log,
      store,
      taskSet,
      goalsSha256: goalsDoc.sha256,
      designManifestSha256: designSha256,
      runVerify: runVerifyFn,
      changedFiles: (base) => changedFilesSince(paths.root, base, ctx.exclude),
      verifyRetries: config.verify.retries,
    });
    const criterionById = new Map(spec.criteria.map((c) => [c.id, c]));
    if (paths.pilot && ev.decision.status==='inconclusive') incompleteCheck = true;
    for (const r of ev.results) {
      for(const e of r.evidence) if(e.attempt && r.status==='pass') attempts.push(e.attempt);
      if (r.status === 'pass') {
        passingGatesCount += 1;
        const crit = criterionById.get(r.criterionId);
        if (optsSpec.countsForStopVerification && crit?.blocking !== false && r.gate !== 'diff' && r.gate !== 'human') {
          qualifyingDeterministicPasses += 1;
        }
      }
      gateSummaries.push(`${scopeId}/${r.criterionId}/${r.gate}:${r.status}`);
    }
    if (ev.decision.accepted) return { ok: true, pendingItems: [] };
    if (ev.decision.status === 'pending_human') {
      const scopeFlag = scopeId === GLOBAL_ACCEPTANCE_SCOPE_ID ? '--global' : scopeId;
      const cliFlags = formatGoalCliFlags(ctx);
      const pendingItems: PendingHumanApprovalItem[] = [];
      for (const cd of ev.decision.criteria) {
        if (!cd.blocking || cd.status !== 'pending_human') continue;
        const humanGate = criterionById.get(cd.id)?.gates.find((g) => g.kind === 'human');
        const humanRes = cd.results.find((r) => r.gate === 'human');
        const byPart = humanGate?.approver ? ` --by ${JSON.stringify(humanGate.approver)}` : ' --by "<name>"';
        pendingItems.push({
          scopeId,
          criterionId: cd.id,
          text: cd.text,
          ...(humanGate?.approver ? { approver: humanGate.approver } : {}),
          command: `symphony approve ${scopeFlag} ${cd.id}${byPart}${cliFlags}`,
          detail: humanRes?.details ?? cd.reason ?? 'waiting for human approval',
        });
      }
      return { ok: false, pendingItems };
    }
    return { ok: false, pendingItems: [], reason: `${scopeId}: ${ev.decision.reasons.join('; ')}` };
  };

  const buildVerifySummary = () => [
    ...verifyLogs,
    ...(gateSummaries.length ? [`Acceptance gates: ${gateSummaries.join(', ')}`] : []),
  ].join('\n');

  if (goalsDoc.globalAcceptance) {
    const r = await evalSpec(GLOBAL_ACCEPTANCE_SCOPE_ID, 'Global Stop Criteria', goalsDoc.globalAcceptance, { countsForStopVerification: true });
    if (r.pendingItems.length) {
      pendingApprovals.push(...r.pendingItems);
    } else if (!r.ok) {
      store.addNote({modeScope:'goals', taskSet, category: 'blocker', title: 'Global acceptance gate failed', content: r.reason ?? 'global gate failed', tags: ['stop_gate'], importance: 3 });
      return { outcome: incompleteCheck ? 'blocked' : 'continue', reason: r.reason ?? 'global acceptance gate failed', verifyStatus: 'fail', verifySummary: buildVerifySummary(), passingGatesCount };
    }
  }

  for (const parsedGoal of goalsDoc.goals) {
    if (!parsedGoal.acceptance) continue;
    const assessed = statusById.get(parsedGoal.id);
    if (parsedGoal.priority !== 'must' && assessed?.status !== 'met') {
      gateSummaries.push(`${parsedGoal.id}:skipped(optional ${assessed?.status ?? 'unmet'})`);
      continue;
    }
    const r = await evalSpec(parsedGoal.id, parsedGoal.title, parsedGoal.acceptance, { countsForStopVerification: parsedGoal.priority === 'must' });
    if (r.pendingItems.length) {
      pendingApprovals.push(...r.pendingItems);
    } else if (!r.ok) {
      const msg = parsedGoal.priority === 'must'
        ? `Mandatory goal ${parsedGoal.id} acceptance gate failed: ${r.reason}`
        : `Optional goal ${parsedGoal.id} was claimed "met" but failed its acceptance gate (fix it or reclassify as partial/deferred): ${r.reason}`;
      store.addNote({modeScope:'goals', taskSet, category: 'blocker', title: `Goal ${parsedGoal.id} gate failed`, content: msg, tags: ['stop_gate', parsedGoal.id], importance: 3 });
      return { outcome: incompleteCheck ? 'blocked' : 'continue', reason: msg, verifyStatus: 'fail', verifySummary: buildVerifySummary(), passingGatesCount };
    }
  }

  // Enforce runtime passing deterministic evidence when requireVerificationOnStop is true BEFORE
  // running final reviews or asking humans for sign-off.
  if (config.goals.requireVerificationOnStop && qualifyingDeterministicPasses === 0) {
    const msg = 'cannot confirm GOALS_MET: requireVerificationOnStop is true, but zero qualifying deterministic checks passed; configure verify.command, add a passing blocking verify/metric/visual gate on global or [must] goals, or set goals.requireVerificationOnStop: false';
    return { outcome: 'blocked', reason: msg, verifyStatus: 'fail', verifySummary: buildVerifySummary(), passingGatesCount };
  }

  if (worktreeRevision(paths.root, ctx.exclude)?.tree !== nonProtectedTreeSha ||
      loadGoalsDoc(paths.goals, { maxBytes: config.goals.maxGoalsBytes }).sha256 !== goalsDoc.sha256 ||
      buildDesignManifest(paths, config, goalsDoc).sha256 !== designSha256) {
    return { outcome: 'continue', reason: 'candidate or requirements changed during acceptance', verifyStatus: 'fail', passingGatesCount };
  }

  // ── Gate 3: Durable Final Code Review & Art Pass Coverage ──────────────────
  if(paths.pilot) {
    boundary();
    const checks=await runContractChecks(paths.pilot,ctx.exclude,nonProtectedTreeSha,ctx.signal);
    if(checks.failure) {
      store.addNote({modeScope:'goals',taskSet,category:'blocker',title:'Required behavior unproved',content:checks.failure,
        tags:['stop_gate','contract'],importance:3});
      return {outcome:checks.blocked?'blocked':'continue',reason:checks.failure,
        verifySummary:checks.failure,verifyStatus:'fail',passingGatesCount};
    }
    attempts.push(...checks.ids);
    verifyLogs.push(...checks.lines);
    passingGatesCount+=checks.ids.length;
  }
  const media=paths.pilot && config.goals.artPass.requiredModalities?.length?captureInputs(paths.pilot,attempts):captures;
  // Run final automated reviews BEFORE requesting human approvals so any blocking review findings
  // are fixed autonomously first rather than invalidating a human sign-off afterwards.
  const policies = stopReviewPolicies(config, media);
  const covered: ReviewPassRow[] = [];
  let ownerReview:string|undefined;
  const ensurePassCoverage = async (kind: 'code_review' | 'art_pass'): Promise<{ ok: boolean; halt?: { category: string; reason: string }; pass?: ReviewPassRow }> => {
    const cfg = kind === 'art_pass' ? config.goals.artPass : config.goals.codeReview;
    const reviewPolicy = policies[kind];
    if (!reviewPolicy) return { ok: true };

    if (kind === 'art_pass' && !media && cfg.cadence === 'on_ui_touch') {
      const repoFiles = trackedRepoFiles(paths.root);
      if (!repoFiles) return { ok: false, halt: { category: 'git', reason: 'Cannot determine art review applicability' } };
      const applicable = isArtPassApplicable({ files: repoFiles, pathGlobs: config.goals.artPass.pathGlobs, goals: activeGoals });
      if (!applicable) {
        const existingSkipped = store.findCompletedReviewPass({
          reviewPolicy,
          reviewScope: 'holistic',
          baseSha: goalSetBaseSha,
          taskSet,
          passKind: 'art_pass',
          reviewedTreeSha: nonProtectedTreeSha,
          goalsSha256: goalsDoc.sha256,
          designManifestSha256: designSha256,
          allowSkipped: true,
        });
        if (!existingSkipped) {
          store.createReviewPass({
            runId: ctx.runId,
            taskSet,
            cycleNum: opts.cycleNum,
            passKind: 'art_pass',
            reviewPolicy,
            reviewScope: 'holistic',
            triggerReason: 'before_stop',
            baseSha: goalSetBaseSha,
            reviewedTreeSha: nonProtectedTreeSha,
            goalsSha256: goalsDoc.sha256,
            designManifestSha256: designSha256,
            status: 'skipped',
            verdict: 'skipped_not_applicable',
            summary: 'no art/UI paths in repo and no [art] goals',
            completedAt: nowIso(),
          });
        }
        return { ok: true };
      }
    }

    const existing = store.findCompletedReviewPass({
      reviewPolicy,
      reviewScope: 'holistic',
      baseSha: goalSetBaseSha,
      taskSet,
      passKind: kind,
      reviewedTreeSha: nonProtectedTreeSha,
      goalsSha256: goalsDoc.sha256,
      designManifestSha256: designSha256,
    });
    if (existing) return { ok: true, pass: existing };

    const pass = store.createReviewPass({
      runId: ctx.runId,
      taskSet,
      cycleNum: opts.cycleNum,
      passKind: kind,
      reviewPolicy,
      reviewScope: 'holistic',
      triggerReason: 'before_stop',
      baseSha: goalSetBaseSha,
      reviewedTreeSha: nonProtectedTreeSha,
      goalsSha256: goalsDoc.sha256,
      designManifestSha256: designSha256,
      status: 'pending',
    });
    const ran = await executeReviewPass({ctx,media:kind==='art_pass'?media:undefined,
      root: paths.root,
      store,
      config,
      runSession: opts.runner,
      pass,
      goalsDoc,
      designContext: opts.designContext,
      commitTreeSha,
      protectedPaths: ctx.protectedPaths,
      readOnlyEvidenceMode: evidenceMode(config, cfg.role, ctx),
    });
    if (!ran.ok) {
      return { ok: false, halt: { category: ran.haltCategory ?? 'review_unavailable', reason: `${kind} before stop failed: ${ran.error ?? 'unavailable'}` } };
    }
    addEvent(ctx, {
      type: kind,
      level: ran.blockingOpenCount > 0 ? 'warning' : 'info',
      message: `final ${kind} on tree ${nonProtectedTreeSha.slice(0, 10)}: ${ran.pass.verdict} (new=${ran.pass.findings_new}, blocking=${ran.blockingOpenCount})`,
    });
    ownerReview=ran.ownerReview;
    return { ok: true, pass: ran.pass };
  };

  for (const kind of ['code_review', 'art_pass'] as const) {
    boundary();
    const cov = await ensurePassCoverage(kind);
    if(ownerReview)return {outcome:'blocked',ownerReview:true,ownerPassId:cov.pass?.id,reason:ownerReview,verifyStatus,passingGatesCount};
    if (cov.pass) covered.push(cov.pass);
    if (!cov.ok) {
      return { outcome: 'halted', reason: cov.halt!.reason, verifyStatus, verifySummary: buildVerifySummary(), passingGatesCount, halt: cov.halt };
    }
  }

  boundary();
  const blockingFindings = openBlockingFindings(store, taskSet, config);
  if (blockingFindings.length) {
    const detail = `Cannot accept GOALS_MET: ${blockingFindings.length} open blocking review finding(s): ${blockingFindings.slice(0, 5).map((f) => `${f.finding_key}[${f.severity}]`).join(', ')}`;
    return { outcome: 'continue', reason: detail, verifyStatus, verifySummary: buildVerifySummary(), passingGatesCount };
  }

  // ── Gate 4: Two-Key Advisor Stop Audit (or explicit SKIPPED_BY_CONFIG) ──────
  let stopAuditVerdict: StopProtocolResult['stopAuditVerdict'] = 'SKIPPED_BY_CONFIG';
  let decisionId:string|undefined,revalidate:(()=>void)|undefined;
  let stopAuditFeedback = 'goals.requireAdvisorStopApproval is false (explicit single-key stop)';

  let handoff:string|undefined;
  if(pendingApprovals.length && !paths.pilot){
    const scopeSummary = pendingApprovals.map((p) => `${p.scopeId}/${p.criterionId}`).join(', ');
    const resumeFlags = formatGoalCliFlags(ctx, { includeMode: true });
    const lines = pendingApprovals.map((p) =>
      `- ${p.scopeId}/${p.criterionId}: ${p.text} (${p.detail}) -> run \`${p.command}\``,
    );
    handoff = (captures ? `Capture manifest ${captures.captureHash} · ${config.goals.artPass.captureManifest}\n` : '') + `waiting for ${pendingApprovals.length} human approval${pendingApprovals.length === 1 ? '' : 's'} (${scopeSummary}) at tree ${nonProtectedTreeSha.slice(0, 12)}:\n${lines.join('\n')}\nThen resume with \`symphony run${resumeFlags}\`.`;
  }
  if (config.goals.requireAdvisorStopApproval) {
    const reviewSummary = covered
      .map((r) => `- ${r.pass_kind}/${r.review_scope ?? 'legacy'}: ${r.status}/${r.verdict ?? '-'} (new=${r.findings_new}, blocking=${r.blocking_open_count}) — ${r.summary ?? ''}`)
      .join('\n');
    const scorecardLines = assessment.goalStatuses.map((s) => {
      const g = activeGoals.find((x) => x.id === s.id);
      return `- ${s.id} [${g?.priority ?? 'must'}] => ${s.status}: ${s.evidence}${s.remaining ? ` (remaining: ${s.remaining})` : ''}`;
    }).join('\n');
    const commitLines = opts.completedTasks.map((t) => `- ${t.id} (${t.status}, verification: ${t.verification_state}, ${t.final_commit_sha ?? '-'}) — ${t.title}`).join('\n');
    const scenarios=paths.pilot?.authorized?.().scenarios.map(s=>({
      ref:s.scopeId+'/'+s.scenarioId,action:s.action,expected:s.expected,check:s.checkId,owner:s.owner
    }));
    const auditPrompt = [
      'You are the independent Advisor performing a strict read-only Stop Audit (`goal_stop_audit`) before Symphony accepts GOALS_MET.',
      `## GOALS.md\n${goalsDoc.raw}`,
      `## Design Docs\n${opts.designContext}`,
      paths.pilot?'':`## Gap Analyzer's 1:1 Goal Scorecard\n${scorecardLines}`,
      paths.pilot?'':`## Gap Analyzer Rationale\n${assessment.rationale}`,
      `## Deterministic Verification & Acceptance Evidence (verifyStatus=${verifyStatus})\n${verifyLogs.join('\n') || '(none)'}\n${gateSummaries.join(', ') || '(no goal gates)'}`,
      `## Durable Review Passes on Tree ${nonProtectedTreeSha.slice(0, 12)}\n${reviewSummary || '(none)'}`,
      paths.pilot?'':`## Completed Synthesized Tasks\n${commitLines || '(none)'}`,
      evidenceMode(config, config.goals.stopAuditRole, ctx)
        ? 'All repository/shell tools are disabled; rely only on the evidence above.'
        : 'Do NOT modify files. Inspect the live repository read-only to confirm claims are grounded.',
      'Assess the original criteria independently. Attempt a counterexample to the highest impact claim. Withhold approval when an automated outcome is contradicted or unknown. Name a minimal discriminating check for each gap. Only named human criteria may remain pending.',
      requestClaims,
      scenarios ? auditInstructions+'\n'+JSON.stringify(scenarios)+'\nRuntime observations '+JSON.stringify(media?.measures ?? []) :
      'Return only JSON {"verdict":"APPROVED|NEEDS_WORK|BLOCKED","feedback":"evidence and remaining gaps"}.',
    ].join('\n\n');

    const prompt=pendingApprovals.length
      ? auditPrompt+'\nAssess automated evidence only. Approval remains provisional pending named human decisions: '+
        pendingApprovals.map(p=>p.scopeId+'/'+p.criterionId).join(', ') : auditPrompt;
    const target=paths.pilot ? stageStop(paths.pilot,{runId:ctx.runId,assessmentId:opts.assessmentId,tree:nonProtectedTreeSha,
      candidate:commitTreeSha,goals:goalsDoc.sha256,design:designSha256,pending:pendingApprovals,attempts,prompt}) : undefined;
    // Recovery needs to distinguish a provisional verdict from final approval
    // even if the process exits just after the Advisor records its answer.
    if(paths.pilot)store.updateGapAssessment(opts.assessmentId,{verify_status:verifyStatus});
    else store.db.prepare(`UPDATE gap_assessments SET verify_status=?,
      progress_vector_json=json_set(coalesce(progress_vector_json,'{}'),'$.stopSnapshot',json(?))
      WHERE id=? AND task_set=?`).run(verifyStatus,JSON.stringify({handoff,captureHash:captures?.captureHash}),opts.assessmentId,taskSet);
    const audit=await decideStop(ctx, opts.runner, opts.assessmentId, prompt, target, policies);
    const auditRes=audit.result;
    if (!auditRes.ok) {
      return {
        outcome: 'halted',
        reason: `Advisor stop audit unavailable: ${auditRes.error ?? 'session failed'}`,
        verifyStatus,
        verifySummary: buildVerifySummary(),
        passingGatesCount,
        halt: { category: auditRes.haltCategory ?? 'advisor_unavailable', reason: `Advisor stop audit unavailable: ${auditRes.error ?? 'session failed'}` },
      };
    }
    stopAuditVerdict=audit.verdict!;
    stopAuditFeedback=audit.feedback!;
    decisionId=auditRes.decision;
    revalidate=auditRes.revalidate;
    if(paths.pilot && target) {
      if(stopAuditVerdict==='APPROVED'){
        const result=resumeStop(paths.pilot,ctx.runId)!;
        return {outcome:result.status==='done'?'approved':'blocked',reason:result.reason!,verifyStatus,
          passingGatesCount,stopAuditVerdict,stopAuditFeedback,verifySummary:buildVerifySummary(),pendingApprovals};
      }
    }

    if (stopAuditVerdict === 'NEEDS_WORK') {
      addEvent(ctx, { type: 'goal_stop_rejected', level: 'warning', message: `Advisor Stop Audit rejected GOALS_MET: ${squash(stopAuditFeedback, 240)}` });
      return {
        outcome: 'continue',
        reason: `Advisor Stop Audit returned NEEDS_WORK: ${squash(stopAuditFeedback, 300)}`,
        verifyStatus,
        verifySummary: buildVerifySummary(),
        stopAuditVerdict,
        stopAuditFeedback,
        advisorRejected: true,
        passingGatesCount,
      };
    }
    if (stopAuditVerdict === 'BLOCKED') {
      return {
        outcome: 'blocked',
        reason: `Advisor Stop Audit returned BLOCKED: ${squash(stopAuditFeedback, 300)}`,
        verifyStatus,
        verifySummary: buildVerifySummary(),
        stopAuditVerdict,
        stopAuditFeedback,
        passingGatesCount,
      };
    }
  } else {
    addEvent(ctx, { type: 'warning', level: 'warning', message: 'GOALS_MET accepted without Advisor Stop Audit (goals.requireAdvisorStopApproval=false)' });
  }

  // Final drift verification right before recording `goals_approved_tree_sha`.
  const finalNonProtected = worktreeRevision(paths.root, ctx.exclude)?.tree;
  const finalGoals = loadGoalsDoc(paths.goals, { maxBytes: config.goals.maxGoalsBytes });
  const finalManifest = buildDesignManifest(paths, config, finalGoals);
  const checked=inspectCaptures(paths.root,config,nonProtectedTreeSha);
  if(!checked.ok || checked.captures?.captureHash!==captures?.captureHash){
    if(decisionId)store.db.prepare("UPDATE advisor_disputes SET phase='invalid' WHERE id=? AND phase='ready'").run(decisionId);
    return captureFailure(checked.ok?'Capture package changed during review.':checked.detail);
  }
  if (finalNonProtected !== nonProtectedTreeSha || finalGoals.sha256 !== goalsDoc.sha256 || finalManifest.sha256 !== designSha256) {
    return {
      outcome: 'continue',
      reason: 'Repository tree or planning docs drifted during stop audit; invalidating GOALS_MET approval',
      verifyStatus,
      stopAuditVerdict,
      stopAuditFeedback,
      passingGatesCount,
    };
  }

  // Batch all outstanding human approvals together AFTER automated verification & reviews are clean.
  if (handoff) {
    recordPendingStop(store,taskSet,opts.assessmentId,handoff,stopAuditVerdict,stopAuditFeedback,
      captures?.captureHash,decisionId,revalidate);
    return {
      outcome: 'blocked',
      reason: handoff,
      verifyStatus, stopAuditVerdict, stopAuditFeedback,
      verifySummary: buildVerifySummary(),
      passingGatesCount,
      pendingApprovals,captureHash:captures?.captureHash,
    };
  }

  store.transaction(() => {
    revalidate?.();
    consume(store,decisionId);
    store.updateRun(ctx.runId, {
      goals_approved_tree_sha: nonProtectedTreeSha,
      goals_sha256: goalsDoc.sha256,
      design_manifest_sha256: designSha256,
    });
    store.updateGapAssessment(opts.assessmentId, {
      verify_status: verifyStatus,
      stop_audit_verdict: stopAuditVerdict,
      stop_audit_feedback: stopAuditFeedback,
    });
    store.addDecision({
      taskSet,
      kind: 'goal_stop',
      summary: `GOALS_MET confirmed (${stopAuditVerdict}) at tree ${nonProtectedTreeSha.slice(0, 12)}`,
      rationale: squash(stopAuditFeedback, 500),
      affectedTasks: activeGoals.map((g) => g.id),
    });
  });

  addEvent(ctx, { type: 'goals_met', message: `GOALS_MET confirmed (${stopAuditVerdict}) at tree ${nonProtectedTreeSha.slice(0, 12)}` });
  await slackNotify(ctx, 'goalsMet', `Goals met (${stopAuditVerdict})`, [
    `${activeGoals.filter((g) => g.priority === 'must').length} mandatory goals met`,
    `tree ${nonProtectedTreeSha.slice(0, 12)}`,
  ]);

  return {
    outcome: 'approved',
    reason: `GOALS_MET confirmed (${stopAuditVerdict})`,
    verifyStatus,
    verifySummary: buildVerifySummary(),
    stopAuditVerdict,
    stopAuditFeedback,
    passingGatesCount,
    approvedTreeSha: nonProtectedTreeSha,
  };
}
