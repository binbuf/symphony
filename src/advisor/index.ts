import {adjudicate,type Challenge} from './adjudication.js';
import {deliberate} from './protocol.js';
import { z } from 'zod';
import { controlJson, legacyLine, runControl, verdictOf, version } from '../control-response.js';
import { createHash } from 'node:crypto';
import type { Config, ModelRoleName } from '../config.js';
import { resolveRole } from '../config.js';
import { getProvider } from '../providers/index.js';
import { assertReadOnlyExtraArgs } from '../providers/common.js';
import type { Provider, SessionKind } from '../providers/types.js';
import { assertReadOnlyProvider } from '../agent-session.js';
import { UsageError, nowIso } from '../util.js';

export type AuthorStatus = 'SATISFIED' | 'REVISE';
export type AdvisorStatus = 'SATISFIED' | 'REVISE';
export type ReviewVerdict = 'APPROVED' | 'NEEDS_CHANGES' | 'PIVOT_NEEDED' | 'BLOCKED';

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const status = z.enum(['SATISFIED', 'REVISE']);
// Legacy fixture helpers. Live drafting uses the versioned protocol in deliberate().
export function parseAuthorOutput(text:string):{draft:string;status:AuthorStatus}{
  const line=legacyLine(text,'AUTHOR_STATUS');
  return {draft:line?.body??'',status:line?.body&&line.value==='SATISFIED'?'SATISFIED':'REVISE'};
}

export function parseAdvisorOutput(text: string): { status: AdvisorStatus; feedback: string } {
  const legacy = legacyLine(text, 'ADVISOR_STATUS');
  const parsed = z.strictObject({ version, status, feedback: z.string() }).safeParse(
    legacy ? { status: legacy.value, feedback: legacy.body } : controlJson(text));
  return parsed.success ? parsed.data : { status: 'REVISE', feedback: 'Invalid advisor decision' };
}

export function parseReviewVerdict(text: string, requireImpact=false): { verdict: ReviewVerdict | undefined; feedback: string } {
  const decision = verdictOf(text, ['APPROVED', 'NEEDS_CHANGES', 'PIVOT_NEEDED', 'BLOCKED']);
  if(requireImpact && decision && decision.verdict!=='APPROVED' &&
     (!decision.findings?.some(f=>f.blocking) || decision.findings.some(f=>f.blocking && !f.impact)))
    return {verdict:undefined,feedback:'Provide blocking findings with impact on the outcome and decision.'};
  if(decision && decision.verdict!=='APPROVED' && decision.findings?.length &&
      !decision.findings.some(f=>f.blocking))return {verdict:undefined,feedback:'A rejection requires a blocking defect. Keep preferences non-blocking.'};
  return { verdict: decision?.verdict, feedback: decision?.feedback || text.trim() };
}


/**
 * Fail-closed check for every active auxiliary role: if its provider cannot enforce read-only flags
 * or tool-disabled evidence-only mode, preflight/daemon startup must exit 4.
 */
export function activeAuxiliaryRoles(config: Config, opts: { mode?: 'roadmap' | 'goals'; extraRoles?: ModelRoleName[] } = {}): ModelRoleName[] {
  const roles = new Set<ModelRoleName>(opts.extraRoles ?? []);
  if (config.advisor.enabled) {
    roles.add(config.advisor.authorRole);
    roles.add(config.advisor.advisorRole);
  }
  if (config.ralph.enabled) roles.add(config.ralph.managerRole);
  if (config.timeoutCheck.enabled) roles.add(config.timeoutCheck.role);
  if (config.watch.enabled) roles.add(config.watch.role);
  const goalActive = opts.mode === 'goals' || (opts.mode === undefined && config.execution.mode === 'goals');
  if (goalActive) {
    roles.add(config.goals.plannerRole);
    if (config.goals.codeReview.enabled && config.goals.codeReview.cadence !== 'off') roles.add(config.goals.codeReview.role);
    if (config.goals.artPass.enabled && config.goals.artPass.cadence !== 'off') roles.add(config.goals.artPass.role);
    if (config.goals.requireAdvisorStopApproval) roles.add(config.goals.stopAuditRole);
  }
  return [...roles];
}

/** Fail closed (exit 4) on contradictory goals-mode configuration (e.g. two-key stop without advisor). */
export function assertGoalModeConfig(config: Config): void {
  if (config.goals.requireAdvisorStopApproval && !config.advisor.enabled) {
    throw new UsageError(
      'goals.requireAdvisorStopApproval is true but advisor.enabled is false; either enable advisor or explicitly set goals.requireAdvisorStopApproval: false to allow single-key stops.',
      4,
    );
  }
}

export function assertAuxiliaryReadOnly(config: Config, extraRoles: ModelRoleName[] = [], opts: { mode?: 'roadmap' | 'goals' } = {}): void {
  const goalActive = opts.mode === 'goals' || (opts.mode === undefined && config.execution.mode === 'goals');
  if (goalActive) assertGoalModeConfig(config);
  const roles = activeAuxiliaryRoles(config, { mode: opts.mode, extraRoles });
  const checked = new Map<string, Provider>();
  for (const role of roles) {
    const spec = resolveRole(config, role);
    const provider = getProvider(spec.provider);
    if (checked.has(provider.name)) continue;
    checked.set(provider.name, provider);
    try {
      assertReadOnlyProvider(provider);
      assertReadOnlyExtraArgs(spec.provider, config.providers[spec.provider]?.extraArgs);
    } catch (e) {
      throw new UsageError(
        `models.${role} uses provider "${spec.provider}" which cannot enforce read-only auxiliary sessions: ${(e as Error).message}`,
        4,
      );
    }
  }
}

export interface AdvisorSessionResult {
  fixture?:boolean;
  sessionId?: string;
  ok: boolean;
  text: string;
  costUsd?: number;
  error?: string;
  haltCategory?: string;
}

export type AdvisorSessionRunner = (req: {
  onRegistered?:(sessionId:string)=>void;
  singleAttempt?:boolean;
  attachments?:import('../providers/types.js').DeliveredAttachment[];
  kind: SessionKind;
  role: ModelRoleName;
  prompt: string;
  taskId?: string;
  timeoutMin?: number;
}) => Promise<AdvisorSessionResult>;

export interface PreReviewResult {
  approved: boolean;
  exhausted: boolean;
  rounds: number;
  plan: string;
  authorStatus: AuthorStatus;
  advisorFeedback: string;
  haltCategory?: string;
  history: Array<{ round: number; role: 'author' | 'advisor'; prompt: string; response: string; ok: boolean }>;
}

export async function runAdvisorPreReview(opts: {
  config: Config;
  runSession: AdvisorSessionRunner;
  taskId: string;
  journal?:import('./protocol.js').Journal;
  taskSpec: string;
  contextPack: string;
  goal: string;
  mode?: 'full' | 'advisor_only';
  initialDraft?: string;
  evaluateTaskSelection?: boolean;
  selectionContext?: string;
  fixtures?: boolean;
  manifest?: import('./evidence.js').Observation[];
}): Promise<PreReviewResult> {
  const planner = opts.mode === 'advisor_only' && !!opts.initialDraft?.trim();
  const result = await deliberate({
    ...opts,
    pre: true,
    planner,
    input: opts.initialDraft,
    maxRounds: opts.config.advisor.maxPreRounds,
    context: [
      'Task ' + opts.taskId,
      'Holistic project goal:\n' + opts.goal,
      'Task specification:\n' + opts.taskSpec,
      opts.selectionContext ? 'Task selection rationale:\n' + opts.selectionContext : '',
      'Structured context pack:\n' + opts.contextPack,
    ]
      .filter(Boolean)
      .join('\n\n'),
    rubric: [
      opts.evaluateTaskSelection
        ? 'Critique task selection, dependencies, deferred alternatives and the highest-value next action.'
        : '',
      'Map changes to criteria, prerequisites, tests and rollback. Identify the strongest alternative, assumptions and cheapest disproof. Assess implementation completeness, correctness against live code, risks and testability.',
      'Even if the plan fully succeeds, what material outcome or required risk reduction follows? Test the expected gain against the strongest counterevidence. Identify what must stay at least as good and how to check it. Challenge low-impact detours and ask why any preparation must precede the earliest safe demonstration. Prefer a reversible candidate with a direct comparison before optional validation at scale. Preserve mandatory checks, safety, authorization and explicit research goals. Treat efficiency preferences alone as nonblocking.',
    ].join(' '),
  });
  return {
    approved: result.converged,
    exhausted: !result.converged,
    rounds: result.rounds,
    plan: result.draft,
    authorStatus: result.authorStatus,
    advisorFeedback: result.feedback,
    haltCategory: result.haltCategory,
    history: result.turns,
  };
}

export interface PostReviewResult {
  preferences?:{findingId:string;reason:string}[];
  decision?: string;
  revalidate?: () => void;
  ok: boolean;
  verdict: ReviewVerdict | undefined;
  feedback: string;
  raw: string;
  costUsd?: number;
  error?: string;
  haltCategory?: string;
}

/** Advisor post-execution review over the exact candidate tree diff and gate evidence. */
export async function runAdvisorPostReview(opts: {
  config: Config;
  runSession: AdvisorSessionRunner;
  taskId: string;
  taskSpec: string;
  plan: string;
  diff: string;
  candidateTree: string;
  baseSha: string;
  gateEvidence: string;
  challenge?: Challenge;
}): Promise<PostReviewResult> {
  const prompt = [
    `You are the Advisor performing a read-only post-execution review for task ${opts.taskId}.`,
    `Approved plan:\n${opts.plan || '(none recorded)'}`,
    `Task specification:\n${opts.taskSpec}`,
    `Base revision: ${opts.baseSha}`,
    `Candidate tree: ${opts.candidateTree}`,
    `Diff (taskBaseSha..candidateTree):\n${opts.diff || '(empty diff)'}`,
    `Deterministic gate evidence:\n${opts.gateEvidence || '(none)'}`,
    'Check the task contract against this candidate and current observations. Compare the actual mechanism with the approved plan and its constraints. Flag consequential omissions or regressions with evidence. Allow equivalent implementations that preserve the intended outcome. Try a counterexample, check for weakened tests and explain missing evidence. Use NEEDS_CHANGES for a repair. For PIVOT_NEEDED identify the disproven assumption, reusable work, changed prerequisites, expected benefit and rollback point. Do not modify files.',
    opts.config.goals.requireReviewImpact ? 'Every non-approval requires a structured blocking finding. Add an impact string (12–1000 characters) to every blocker explaining the affected outcome and decision. State the exact reproducer or missing proof in reason. Separate unrelated follow-up work.' : '',
    'Limit this pass to the approved task contract and concrete regressions. Leave broad quality and style critique to independent review. Classify failed requirements as mandatory_defect and material regressions as material_defect. Use stable IDs and blocking:true for required repairs. Aesthetics or style with no violated criterion are subjective_judgment, blocking:false. If only preferences remain and checks pass, APPROVE and reserve those choices for the owner. Never downgrade a missing required check or claim to have seen unavailable media.',
    'Return only JSON {"verdict":"APPROVED|NEEDS_CHANGES|PIVOT_NEEDED|BLOCKED","feedback":"...","findings":[{"findingId":"...","classification":"mandatory_defect|material_defect|subjective_judgment","blocking":true,"reason":"...","impact":"Decision or outcome at risk"}]}. Keep repair feedback limited to blockers.',
  ].join('\n\n');
  const request = {
    kind: 'advisor_post' as const,
    role: opts.config.advisor.advisorRole,
    prompt,
    taskId: opts.taskId,
    timeoutMin: opts.config.advisor.timeoutMin,
  };
  const initial = () =>
    runControl(opts.runSession, request, (text) =>
      parseReviewVerdict(text, opts.config.goals.requireReviewImpact).verdict ? undefined : 'Invalid post verdict. Preferences never block. Include a structured finding and its impact for each blocker.',
    );
  const res: AdvisorSessionResult & { decision?: string; revalidate?: () => void } = opts.challenge
    ? await adjudicate({...opts.challenge,validate:(text,withdrawn)=>parseReviewVerdict(text,opts.config.goals.requireReviewImpact).verdict
        ? opts.challenge!.validate(text,withdrawn) : 'Invalid post verdict or preference-only rejection'}, opts.runSession, request, initial)
    : await initial();
  if (!res.ok) {
    return {
      ok: false,
      verdict: undefined,
      feedback: res.error ?? 'Advisor session unavailable',
      raw: res.text,
      costUsd: res.costUsd,
      error: res.error ?? 'Advisor session unavailable',
      ...(res.haltCategory ? { haltCategory: res.haltCategory } : {}),
    };
  }
  const parsed = parseReviewVerdict(res.text,opts.config.goals.requireReviewImpact);
  if(!parsed.verdict) return {ok:false,verdict:undefined,feedback:parsed.feedback,error:parsed.feedback,raw:res.text};
  return {
    ok: true,
    decision: res.decision,
    revalidate: res.revalidate,
    verdict: parsed.verdict,
    preferences: verdictOf(res.text,['APPROVED','NEEDS_CHANGES','PIVOT_NEEDED','BLOCKED'])?.findings
      ?.filter(f=>f.classification==='subjective_judgment'),
    feedback: parsed.feedback,
    raw: res.text,
    costUsd: res.costUsd,
  };
}

export interface ConvergeState {
  draft: string;
  draftSha256: string;
  authorStatus: AuthorStatus;
  advisorStatus: AdvisorStatus | undefined;
  advisorReviewedSha: string | undefined;
  feedback: string;
}

/** Convergence contract: both sides SATISFIED on the exact same draft hash. */
export function isConverged(s: Pick<ConvergeState, 'draftSha256' | 'authorStatus' | 'advisorStatus' | 'advisorReviewedSha'>): boolean {
  return s.authorStatus === 'SATISFIED'
    && s.advisorStatus === 'SATISFIED'
    && s.advisorReviewedSha === s.draftSha256;
}

export interface AdviseOptions {
  journal?:import('./protocol.js').Journal;
  fixtures?: boolean;
  inputText: string;
  inputLabel: string;
  query?: string;
  context?: string;
  maxRounds?: number;
  transcript?: (line: string) => void;
}

export interface AdviseResult {
  haltCategory?: string;
  error?: string;
  converged: boolean;
  draft: string;
  draftSha256: string;
  rounds: number;
  authorStatus: AuthorStatus;
  advisorStatus: AdvisorStatus | undefined;
  feedback: string;
  history: Array<{ round: number; role: 'advisor' | 'author'; response: string; ok: boolean; costUsd?: number }>;
  totalCostUsd: number;
}

/**
 * Standalone same-draft convergence loop used by `symphony advise`. The Advisor must confirm the
 * exact draft hash the Author is SATISFIED with before convergence can be declared.
 */
export async function runAdviseConvergence(opts: {
  config: Config;
  runSession: AdvisorSessionRunner;
  advise: AdviseOptions;
}): Promise<AdviseResult> {
  const { advise: a } = opts;
  return deliberate({
    ...opts,
    taskId: 'advise',
    journal:a.journal,
    maxRounds: a.maxRounds ?? 6,
    fixtures: a.fixtures,
    fileFirst: !a.query && !!a.inputText.trim(),
    input: a.query ? undefined : a.inputText,
    query: a.query,
    context: [
      a.query ? 'User query: ' + a.query : 'Original document ' + a.inputLabel + '\n' + a.inputText,
      a.context,
    ]
      .filter(Boolean)
      .join('\n'),
    transcript: a.transcript,
  });
}

export { nowIso };
