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
function authorDecision(text: string) {
  const legacy = legacyLine(text, 'AUTHOR_STATUS');
  const parsed = z.strictObject({ version, status, draft: z.string() }).safeParse(
    legacy ? { status: legacy.value, draft: legacy.body } : controlJson(text));
  return parsed.success ? parsed.data : undefined;
}

export function parseAuthorOutput(text: string): { draft: string; status: AuthorStatus; reply: string } {
  const decision = authorDecision(text);
  return { draft: cleanDraft(decision?.draft ?? ''), status: decision?.status ?? 'REVISE', reply: '' };
}

export function parseAdvisorOutput(text: string): { status: AdvisorStatus; feedback: string } {
  const legacy = legacyLine(text, 'ADVISOR_STATUS');
  const parsed = z.strictObject({ version, status, feedback: z.string() }).safeParse(
    legacy ? { status: legacy.value, feedback: legacy.body } : controlJson(text));
  return parsed.success ? parsed.data : { status: 'REVISE', feedback: 'Invalid advisor decision' };
}

export function parseReviewVerdict(text: string): { verdict: ReviewVerdict | undefined; feedback: string } {
  const decision = verdictOf(text, ['APPROVED', 'NEEDS_CHANGES', 'PIVOT_NEEDED', 'BLOCKED']);
  return { verdict: decision?.verdict, feedback: decision?.feedback || text.trim() };
}

function cleanDraft(text: string): string {
  let draft = text.trim();
  const fence = /^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i.exec(draft);
  if (fence) draft = fence[1].trim();
  return draft;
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
  sessionId?: string;
  ok: boolean;
  text: string;
  costUsd?: number;
  error?: string;
  haltCategory?: string;
}

export type AdvisorSessionRunner = (req: {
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

/** Parse optional explicit `CONFIRM_DRAFT_SHA: <hex-prefix>` line from Author output. */
function parseConfirmDraftSha(text: string): string | undefined {
  const matches = [...text.matchAll(/^\s*CONFIRM_DRAFT_SHA\s*:\s*([a-f0-9]{8,64})\b\s*$/gim)];
  const last = matches[matches.length - 1];
  return last ? last[1].toLowerCase() : undefined;
}

/**
 * Author drafts, Advisor critiques, bounded by maxPreRounds.
 * Supports `advisor_only` skipping Round 1 Author when an initialDraft is supplied.
 * Alignment requires mutual satisfaction (`authorStatus === 'SATISFIED'` AND Advisor `VERDICT: APPROVED`)
 * on the exact same draft hash (`sha256(plan)`). Every subsequent Author round always receives the
 * complete current draft and must either reproduce/revise it substantively or explicitly cite
 * `CONFIRM_DRAFT_SHA: <prefix>` matching that draft before mutual alignment can be established.
 */
export async function runAdvisorPreReview(opts: {
  config: Config;
  runSession: AdvisorSessionRunner;
  taskId: string;
  taskSpec: string;
  contextPack: string;
  goal: string;
  mode?: 'full' | 'advisor_only';
  initialDraft?: string;
  evaluateTaskSelection?: boolean;
  selectionContext?: string;
}): Promise<PreReviewResult> {
  const { config } = opts;
  const maxRounds = Math.max(1, config.advisor.maxPreRounds);
  const history: PreReviewResult['history'] = [];
  let plan = opts.initialDraft?.trim() ?? '';
  let planSha = sha256(plan);
  let authorStatus: AuthorStatus = opts.mode === 'advisor_only' && plan ? 'SATISFIED' : 'REVISE';
  let advisorFeedback = '';
  let advisorApprovedSha: string | undefined;
  let approved = false;
  let rounds = 0;

  for (let round = 1; round <= maxRounds; round++) {
    rounds = round;
    const skipAuthor = round === 1 && opts.mode === 'advisor_only' && Boolean(plan);
    if (!skipAuthor) {
      const advisorNote = advisorApprovedSha === planSha && authorStatus === 'REVISE'
        ? `The Advisor approved your previous draft (sha256 ${planSha.slice(0, 12)}), but you marked AUTHOR_STATUS: REVISE.\nReview the complete current draft below. Either return a complete revised plan, OR confirm the exact draft below unchanged by repeating it in full (or writing \`CONFIRM_DRAFT_SHA: ${planSha.slice(0, 12)}\`) with JSON status SATISFIED.\nAdvisor notes:\n${advisorFeedback}`
        : (advisorFeedback ? `Advisor feedback from the previous round:\n${advisorFeedback}` : 'This is the first drafting round.');
      const authorPrompt = [
        `You are the Author reviewing the design for task ${opts.taskId}.`,
        `Holistic project goal:\n${opts.goal}`,
        `Task specification:\n${opts.taskSpec}`,
        opts.selectionContext ? `Task selection rationale:\n${opts.selectionContext}` : '',
        plan ? `Current draft plan (sha256 ${planSha.slice(0, 12)}):\n${plan}` : '',
        `Structured context pack:\n${opts.contextPack}`,
        advisorNote,
        'Map each change to a criterion, prerequisite, check and rollback. State what must survive and the cheapest observation that would disprove the plan.',
        plan
          ? `Return the complete, implementation-ready plan (or confirm the exact current draft unchanged with \`CONFIRM_DRAFT_SHA: ${planSha.slice(0, 12)}\`). Do not modify files.`
          : 'Draft a concrete, implementation-ready plan against the live codebase and memory. Do not modify files.',
        'Return only JSON {"status":"SATISFIED|REVISE","draft":"full draft or CONFIRM_DRAFT_SHA line"}.',
      ].filter(Boolean).join('\n\n');
      const authorRes = await runControl(opts.runSession, {
        kind: 'author_review',
        role: config.advisor.authorRole,
        prompt: authorPrompt,
        taskId: opts.taskId,
        timeoutMin: config.advisor.timeoutMin,
      }, text => authorDecision(text) ? undefined : 'Invalid author_review response');
      history.push({ round, role: 'author', prompt: authorPrompt, response: authorRes.text, ok: authorRes.ok });
      if (!authorRes.ok) {
        return {
          approved: false,
          exhausted: true,
          rounds,
          plan,
          authorStatus: 'REVISE',
          advisorFeedback: authorRes.error ?? 'Author session unavailable',
          ...(authorRes.haltCategory ? { haltCategory: authorRes.haltCategory } : {}),
          history,
        };
      }
      const parsedAuthor = parseAuthorOutput(authorRes.text);
      const confirmSha = parseConfirmDraftSha(parsedAuthor.draft);
      if (confirmSha && /^CONFIRM_DRAFT_SHA:\s*[a-f0-9]{8,64}$/i.test(parsedAuthor.draft)) parsedAuthor.draft = '';
      const explicitConfirm = Boolean(plan && confirmSha && planSha.startsWith(confirmSha) && !parsedAuthor.draft);

      if (explicitConfirm) {
        authorStatus = parsedAuthor.status;
        if (authorStatus === 'SATISFIED' && advisorApprovedSha === planSha) {
          approved = true;
          break;
        }
      } else if (parsedAuthor.draft) {
        const nextSha = sha256(parsedAuthor.draft);
        if (nextSha !== planSha) {
          // Any substantive draft revision invalidates prior Advisor sign-off on the old hash.
          advisorApprovedSha = undefined;
        }
        plan = parsedAuthor.draft;
        planSha = nextSha;
        authorStatus = parsedAuthor.status;
        // If Author reproduced the exact draft hash the Advisor already approved and marked SATISFIED, we are aligned.
        if (authorStatus === 'SATISFIED' && advisorApprovedSha === planSha) {
          approved = true;
          break;
        }
      } else {
        // Bare `AUTHOR_STATUS: SATISFIED` with no draft body and no matching `CONFIRM_DRAFT_SHA`
        // cannot silently confirm an unconfirmed prior draft.
        authorStatus = 'REVISE';
        advisorApprovedSha = undefined;
        advisorFeedback = 'Your previous response omitted the plan draft and did not include a matching CONFIRM_DRAFT_SHA. Return the complete plan (or CONFIRM_DRAFT_SHA matching the current draft) before marking AUTHOR_STATUS: SATISFIED.';
        continue;
      }
    }

    const selectionRubric = opts.evaluateTaskSelection
      ? 'Critique BOTH (1) task selection — whether this is the highest-value next action for the active goals, why independent alternatives were deferred, and whether dependencies/scope are sound — AND (2) implementation completeness, correctness against the live codebase, risks, and testability. Do not modify files.'
      : 'Critique the plan for completeness, correctness against the live codebase, risks and testability. Do not modify files.';
    const advisorPrompt = [
      `You are the Advisor performing a strict read-only pre-execution review for task ${opts.taskId}.`,
      `Holistic project goal:\n${opts.goal}`,
      `Task specification:\n${opts.taskSpec}`,
      opts.selectionContext ? `Task selection rationale:\n${opts.selectionContext}` : '',
      `Structured context pack:\n${opts.contextPack}`,
      `Author's draft plan (sha256 ${planSha.slice(0, 12)}, authorStatus=${authorStatus}):\n${plan}`,
      selectionRubric,
      'Separate selection and implementation feedback. Name the strongest eligible alternative and untested assumption. Request changes only for material risks.',
      'Return only JSON {"verdict":"APPROVED|NEEDS_CHANGES","feedback":"..."}',
    ].filter(Boolean).join('\n\n');
    const advisorRes = await runControl(opts.runSession, {
      kind: 'advisor_pre',
      role: config.advisor.advisorRole,
      prompt: advisorPrompt,
      taskId: opts.taskId,
      timeoutMin: config.advisor.timeoutMin,
    }, text => verdictOf(text, ['APPROVED', 'NEEDS_CHANGES']) ? undefined : 'Invalid advisor_pre response');
    history.push({ round, role: 'advisor', prompt: advisorPrompt, response: advisorRes.text, ok: advisorRes.ok });
    if (!advisorRes.ok) {
      return {
        approved: false,
        exhausted: true,
        rounds,
        plan,
        authorStatus,
        advisorFeedback: advisorRes.error ?? 'Advisor session unavailable',
        ...(advisorRes.haltCategory ? { haltCategory: advisorRes.haltCategory } : {}),
        history,
      };
    }
    const verdict = parseReviewVerdict(advisorRes.text);
    advisorFeedback = verdict.feedback;
    if (verdict.verdict === 'APPROVED') {
      advisorApprovedSha = planSha;
      if (authorStatus === 'SATISFIED') {
        approved = true;
        break;
      }
    } else {
      advisorApprovedSha = undefined;
    }
  }
  return {
    approved,
    exhausted: !approved,
    rounds,
    plan,
    authorStatus,
    advisorFeedback,
    history,
  };
}

export interface PostReviewResult {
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
}): Promise<PostReviewResult> {
  const prompt = [
    `You are the Advisor performing a read-only post-execution review for task ${opts.taskId}.`,
    `Approved plan:\n${opts.plan || '(none recorded)'}`,
    `Task specification:\n${opts.taskSpec}`,
    `Base revision: ${opts.baseSha}`,
    `Candidate tree: ${opts.candidateTree}`,
    `Diff (taskBaseSha..candidateTree):\n${opts.diff || '(empty diff)'}`,
    `Deterministic gate evidence:\n${opts.gateEvidence || '(none)'}`,
    'Check the task contract against this candidate and current observations. Try a counterexample, check for weakened tests and explain missing evidence. Use NEEDS_CHANGES for a repair. For PIVOT_NEEDED identify the disproven assumption, reusable work, changed prerequisites, expected benefit and rollback point. Do not modify files.',
    'Return only JSON {"verdict":"APPROVED|NEEDS_CHANGES|PIVOT_NEEDED|BLOCKED","feedback":"..."}',
  ].join('\n\n');
  const res = await runControl(opts.runSession, {
    kind: 'advisor_post',
    role: opts.config.advisor.advisorRole,
    prompt,
    taskId: opts.taskId,
    timeoutMin: opts.config.advisor.timeoutMin,
  }, text => parseReviewVerdict(text).verdict ? undefined : 'Invalid advisor_post response');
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
  const parsed = parseReviewVerdict(res.text);
  return { ok: true, verdict: parsed.verdict, feedback: parsed.feedback, raw: res.text, costUsd: res.costUsd };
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
  inputText: string;
  inputLabel: string;
  query?: string;
  context?: string;
  maxRounds?: number;
  transcript?: (line: string) => void;
}

export interface AdviseResult {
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
  const { config, runSession, advise } = opts;
  const maxRounds = Math.max(1, advise.maxRounds ?? 5);
  const history: AdviseResult['history'] = [];
  let totalCost = 0;
  let draft = advise.inputText;
  let authorStatus: AuthorStatus = 'REVISE';
  let advisorStatus: AdvisorStatus | undefined;
  let advisorReviewedSha: string | undefined;
  let feedback = '';
  let rounds = 0;

  const basePrompt = [
    advise.query ? `User query: ${advise.query}` : `Document to refine (${advise.inputLabel}):\n${advise.inputText}`,
    advise.context ? `Additional reference context:\n${advise.context}` : '',
  ].filter(Boolean).join('\n\n');
  let authorReply = '';
  let draftSha = sha256(draft);

  const callAdvisor = async (round: number, reviewedDraft: string): Promise<boolean> => {
    const advisorPrompt = [
      `You are the Advisor performing a read-only critique.`,
      basePrompt,
      `Current draft to review (sha256 ${sha256(reviewedDraft)}):\n${reviewedDraft}`,
      authorReply ? `Author's latest reply:\n${authorReply}` : '',
      'Give concrete, actionable feedback. Do not modify files.',
      'End with exactly one line: ADVISOR_STATUS: SATISFIED or ADVISOR_STATUS: REVISE.',
    ].filter(Boolean).join('\n\n');
    const advisorRes = await runSession({
      kind: 'advise_cli',
      role: config.advisor.advisorRole,
      prompt: advisorPrompt,
      taskId: 'advise',
      timeoutMin: config.advisor.timeoutMin,
    });
    totalCost += advisorRes.costUsd ?? 0;
    history.push({ round, role: 'advisor', response: advisorRes.text, ok: advisorRes.ok, costUsd: advisorRes.costUsd });
    advise.transcript?.(`\n## Round ${round} · Advisor (${advisorRes.ok ? 'ok' : 'failed'})\n\n${advisorRes.text}\n`);
    if (!advisorRes.ok) {
      feedback = advisorRes.error ?? 'Advisor session unavailable';
      advisorStatus = 'REVISE';
      advisorReviewedSha = undefined;
      return false;
    }
    const parsed = parseAdvisorOutput(advisorRes.text);
    advisorStatus = parsed.status;
    advisorReviewedSha = sha256(reviewedDraft);
    feedback = parsed.feedback;
    return true;
  };

  const callAuthor = async (round: number): Promise<boolean> => {
    const authorPrompt = [
      `You are the Author refining a document.`,
      basePrompt,
      `Current draft:\n${draft}`,
      feedback ? `Advisor feedback:\n${feedback}` : 'This is the first drafting round: improve the input into a concrete, complete final document.',
      'Incorporate the feedback and return the complete revised markdown document.',
      'Do not modify files. After the document, end with exactly one line: AUTHOR_STATUS: SATISFIED or AUTHOR_STATUS: REVISE.',
    ].join('\n\n');
    const authorRes = await runSession({
      kind: 'advise_cli',
      role: config.advisor.authorRole,
      prompt: authorPrompt,
      taskId: 'advise',
      timeoutMin: config.advisor.timeoutMin,
    });
    totalCost += authorRes.costUsd ?? 0;
    history.push({ round, role: 'author', response: authorRes.text, ok: authorRes.ok, costUsd: authorRes.costUsd });
    advise.transcript?.(`\n## Round ${round} · Author (${authorRes.ok ? 'ok' : 'failed'})\n\n${authorRes.text}\n`);
    if (!authorRes.ok) {
      feedback = authorRes.error ?? 'Author session unavailable';
      authorStatus = 'REVISE';
      return false;
    }
    const parsed = parseAuthorOutput(authorRes.text);
    if (parsed.draft) draft = parsed.draft;
    draftSha = sha256(draft);
    authorStatus = parsed.status;
    authorReply = parsed.reply;
    // Any newly produced draft hash requires a fresh Advisor confirmation; an unchanged hash keeps it.
    if (advisorReviewedSha !== draftSha) {
      advisorStatus = undefined;
      advisorReviewedSha = undefined;
    }
    return true;
  };

  const convergedResult = (): AdviseResult => ({
    converged: true,
    draft,
    draftSha256: draftSha,
    rounds,
    authorStatus,
    advisorStatus,
    feedback,
    history,
    totalCostUsd: totalCost,
  });

  // Round 1: Advisor critiques input -> Author produces Draft 1.
  rounds = 1;
  await callAdvisor(1, draft);
  await callAuthor(1);
  if (isConverged({ draftSha256: draftSha, authorStatus, advisorStatus, advisorReviewedSha })) return convergedResult();

  // Rounds 2..N: Advisor reviews Draft k; convergence only on the exact same draft hash.
  for (let round = 2; round <= maxRounds; round++) {
    rounds = round;
    await callAdvisor(round, draft);
    if (isConverged({ draftSha256: draftSha, authorStatus, advisorStatus, advisorReviewedSha })) return convergedResult();
    if (round === maxRounds) break;
    await callAuthor(round);
    if (isConverged({ draftSha256: draftSha, authorStatus, advisorStatus, advisorReviewedSha })) return convergedResult();
  }

  return {
    converged: false,
    draft,
    draftSha256: draftSha,
    rounds,
    authorStatus,
    advisorStatus,
    feedback,
    history,
    totalCostUsd: totalCost,
  };
}

export { nowIso };
