import { z } from 'zod';
import type { AdvisorSessionRunner } from '../advisor/index.js';
import type { Config, FindingSeverity } from '../config.js';
import { extractStructuredJson } from '../ralph/boundary.js';
import type { GoalRow, ReviewFindingRow, ReviewPassRow, TaskRow } from '../store/index.js';
import { squash } from '../util.js';
import type { ParsedGoalsDoc } from './parser.js';

export type GapDecision = 'next_task' | 'goals_met' | 'blocked';
export type AssessedGoalStatus = 'met' | 'partial' | 'unmet' | 'deferred' | 'blocked';

export interface AssessedGoalEntry {
  id: string;
  status: AssessedGoalStatus;
  evidence: string;
  remaining: string;
}

export interface GapItem {
  key: string;
  goalIds: string[];
  severity: FindingSeverity;
  summary: string;
}

export interface SynthesizedNextTask {
  title: string;
  origin: 'goal_gap' | 'code_review' | 'art_pass';
  goalIds: string[];
  gapKey: string;
  recommendedRole: 'workhorse' | 'art' | 'escalation';
  addressesFindings: string[];
  verifyProfiles: string[];
  suggestedChecks: string[];
  specMarkdown: string;
}

export interface LookaheadItem {
  title: string;
  goalIds: string[];
}

export interface GapAnalysisResponse {
  decision: GapDecision;
  rationale: string;
  goalStatuses: AssessedGoalEntry[];
  gaps: GapItem[];
  nextTask?: SynthesizedNextTask;
  lookahead: LookaheadItem[];
  blockReason?: string;
}

const goalStatusSchema = z.strictObject({
  id: z.string().trim().min(1),
  status: z.enum(['met', 'partial', 'unmet', 'deferred', 'blocked']),
  evidence: z.string().default(''),
  remaining: z.string().default(''),
});

const gapItemSchema = z.strictObject({
  key: z.string().trim().min(1),
  goalIds: z.array(z.string().trim().min(1)).default([]),
  severity: z.enum(['critical', 'high', 'medium', 'low']).default('medium'),
  summary: z.string().trim().min(1),
});

const nextTaskSchema = z.strictObject({
  title: z.string().trim().min(1),
  origin: z.enum(['goal_gap', 'code_review', 'art_pass']).default('goal_gap'),
  goalIds: z.array(z.string().trim().min(1)).default([]),
  gapKey: z.string().trim().min(1),
  recommendedRole: z.enum(['workhorse', 'art', 'escalation']).default('workhorse'),
  addressesFindings: z.array(z.string().trim().min(1)).default([]),
  verifyProfiles: z.array(z.string().trim().min(1)).default([]),
  suggestedChecks: z.array(z.string().trim().min(1)).default([]),
  specMarkdown: z.string().trim().min(1),
});

const lookaheadSchema = z.strictObject({
  title: z.string().trim().min(1),
  goalIds: z.array(z.string().trim().min(1)).default([]),
});

const gapResponseSchema = z.strictObject({
  decision: z.enum(['next_task', 'goals_met', 'blocked']),
  rationale: z.string().trim().min(1),
  goalStatuses: z.array(goalStatusSchema),
  gaps: z.array(gapItemSchema).default([]),
  nextTask: nextTaskSchema.optional(),
  lookahead: z.array(lookaheadSchema).default([]),
  blockReason: z.string().optional(),
});

export interface GapValidationContext {
  activeGoals: GoalRow[];
  allowedVerifyProfiles: string[];
  openFindingKeys?: Set<string>;
}

/**
 * Strictly validate a Gap Analysis response:
 * 1. Valid JSON matching strict Zod schema (no raw shell command field permitted).
 * 2. Exact 1:1 bijection between `goalStatuses` and `activeGoals` (no omitted, duplicate, unknown, or superseded IDs).
 * 3. `must` goals may NEVER be marked `deferred`.
 * 4. `decision === 'goals_met'` requires EVERY active `must` goal to be `met` with non-empty `evidence`.
 * 5. `decision === 'next_task'` requires `nextTask` with recognized `goalIds` (or open finding keys) and allowlisted `verifyProfiles`.
 * 6. `decision === 'blocked'` requires non-empty `blockReason`.
 */
export function parseAndValidateGapResponse(
  rawText: string,
  ctx: GapValidationContext,
): { ok: true; value: GapAnalysisResponse } | { ok: false; errors: string[] } {
  const extracted = extractStructuredJson(rawText);
  if (!extracted) {
    return { ok: false, errors: ['response did not contain a valid JSON object'] };
  }
  const parsed = gapResponseSchema.safeParse(extracted);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`),
    };
  }

  const data = parsed.data;
  const errors: string[] = [];
  const activeById = new Map(ctx.activeGoals.map((g) => [g.id, g]));
  const seen = new Set<string>();

  for (const gs of data.goalStatuses) {
    if (seen.has(gs.id)) {
      errors.push(`goalStatuses contains duplicate goal id "${gs.id}"`);
      continue;
    }
    seen.add(gs.id);
    const goal = activeById.get(gs.id);
    if (!goal) {
      errors.push(`goalStatuses references unknown or superseded goal id "${gs.id}"`);
      continue;
    }
    if (goal.priority === 'must' && gs.status === 'deferred') {
      errors.push(`mandatory [must] goal "${gs.id}" cannot be marked "deferred"`);
    }
    if (gs.status === 'met' && !gs.evidence.trim()) {
      errors.push(`goal "${gs.id}" is marked "met" without concrete evidence`);
    }
  }

  for (const g of ctx.activeGoals) {
    if (!seen.has(g.id)) {
      errors.push(`goalStatuses omitted active goal "${g.id}" (must include exactly one entry per active goal)`);
    }
  }

  if (data.decision === 'goals_met') {
    for (const g of ctx.activeGoals) {
      if (g.priority !== 'must') continue;
      const entry = data.goalStatuses.find((s) => s.id === g.id);
      if (!entry || entry.status !== 'met') {
        errors.push(`decision "goals_met" rejected: mandatory [must] goal "${g.id}" has status "${entry?.status ?? 'missing'}" (must be "met")`);
      } else if (!entry.evidence.trim()) {
        errors.push(`decision "goals_met" rejected: mandatory [must] goal "${g.id}" has empty evidence`);
      }
    }
  } else if (data.decision === 'next_task') {
    if (!data.nextTask) {
      errors.push('decision "next_task" requires a "nextTask" object');
    } else {
      const nt = data.nextTask;
      for (const gid of nt.goalIds) {
        if (!activeById.has(gid)) errors.push(`nextTask.goalIds references unknown/superseded goal "${gid}"`);
      }
      if (!nt.goalIds.length && !nt.addressesFindings.length) {
        errors.push('nextTask must reference at least one active goalId or open finding key');
      }
      const allowedProfiles = new Set(ctx.allowedVerifyProfiles);
      for (const p of nt.verifyProfiles) {
        if (!allowedProfiles.has(p)) {
          errors.push(`nextTask.verifyProfiles "${p}" is not in allowed verify.profiles (${ctx.allowedVerifyProfiles.join(', ') || 'none configured'})`);
        }
      }
    }
  } else if (data.decision === 'blocked') {
    if (!data.blockReason?.trim()) {
      errors.push('decision "blocked" requires a non-empty "blockReason"');
    }
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, value: data };
}

export interface GapPromptOptions {
  assessmentNum: number;
  tasksExecuted: number;
  maxCycles: number;
  finalAssessment: boolean;
  goalsDoc: ParsedGoalsDoc;
  activeGoals: GoalRow[];
  designContext: string;
  repoMap: string;
  gitLog: string;
  gitStatus: string;
  baselineVerifySummary?: string;
  completedTasks: TaskRow[];
  recentReviews: ReviewPassRow[];
  openFindings: ReviewFindingRow[];
  contextPack: string;
  globalSteering: string;
  goalSteering: Array<{ goalId: string; notes: string[] }>;
  goalsChangeDiff?: string;
  allowedVerifyProfiles: Record<string, string>;
  consecutiveReviewFixCycles: number;
  maxReviewFixCycles: number;
  readOnlyEvidenceMode: boolean;
}

export function buildGapAnalysisPrompt(opts: GapPromptOptions): string {
  const goalList = opts.activeGoals.map((g) =>
    `- ${g.id} [${g.priority}]${g.tags.length ? ` [${g.tags.join(',')}]` : ''} (${g.status}) — ${g.title}${g.evidence_summary ? `\n  Last evidence: ${squash(g.evidence_summary, 240)}` : ''}${g.remaining_summary ? `\n  Last remaining: ${squash(g.remaining_summary, 240)}` : ''}`,
  ).join('\n');

  const historyLines = opts.completedTasks.slice(-15).map((t) =>
    `- ${t.id} [${t.status}] (${t.origin}; goals: ${t.goalIds.join(',') || '-'}; gap: ${t.gap_key ?? '-'}; commit: ${t.final_commit_sha ?? '-'}) — ${t.title}${t.summary ? `: ${squash(t.summary, 160)}` : ''}`,
  ).join('\n');

  const findingLines = opts.openFindings.map((f) =>
    `- [${f.severity.toUpperCase()}/${f.pass_kind}] ${f.finding_key}: ${f.title} (${f.files.join(', ') || 'repo'}) — ${squash(f.detail, 220)} | Rec: ${squash(f.recommendation, 180)}`,
  ).join('\n');

  const reviewLines = opts.recentReviews.slice(-8).map((r) =>
    `- #${r.id} ${r.pass_kind} (${r.status}/${r.verdict ?? '-'}) on ${r.source_task_id ?? 'tree'} · tree ${r.reviewed_tree_sha.slice(0, 10)} · new=${r.findings_new} resolved=${r.findings_resolved} blocking=${r.blocking_open_count}${r.summary ? ` — ${squash(r.summary, 160)}` : ''}`,
  ).join('\n');

  const profileLines = Object.entries(opts.allowedVerifyProfiles).map(([k, cmd]) => `- "${k}": \`${cmd}\``).join('\n');
  const steeringBlocks: string[] = [];
  if (opts.globalSteering) steeringBlocks.push(`Global steering:\n${opts.globalSteering}`);
  for (const gs of opts.goalSteering) {
    if (gs.notes.length) steeringBlocks.push(`Goal ${gs.goalId} steering:\n${gs.notes.map((n) => `- ${n}`).join('\n')}`);
  }

  return [
    `You are the Live Gap Analyzer (strictly read-only) for Symphony Goal-Driven Execution (assessment #${opts.assessmentNum}, tasks executed: ${opts.tasksExecuted}${opts.maxCycles > 0 ? `/${opts.maxCycles}` : ''}${opts.finalAssessment ? ' — FINAL ASSESSMENT after last permitted task' : ''}).`,
    'Your job: compare the LIVE codebase against docs/GOALS.md and docs/design/**, produce an honest 1:1 Goal Scorecard, and decide whether to synthesize the single highest-leverage next task (`next_task`), declare that goals are met "good enough" (`goals_met`), or park for a human (`blocked`).',
    opts.goalsChangeDiff ? `## Requirements Changed Since Last Assessment\n${opts.goalsChangeDiff}` : '',
    `## Human-Authored GOALS.md\n${opts.goalsDoc.raw}`,
    `## Active Goals in SQLite (MUST include EXACTLY ONE goalStatuses entry for EVERY id below)\n${goalList}`,
    `## Design Docs\n${opts.designContext}`,
    `## Live Repository State\nGit status:\n${opts.gitStatus || '(clean)'}\n\nRecent commits:\n${opts.gitLog || '(no commits yet)'}\n\nRepo map:\n${opts.repoMap || '(empty)'}`,
    opts.baselineVerifySummary ? `## Latest Verification Baseline\n${opts.baselineVerifySummary}` : '',
    `## Synthesized Task History\n${historyLines || '_No tasks executed yet._'}`,
    `## Recent Durable Review Passes\n${reviewLines || '_None yet._'}`,
    `## Open Code Review & Art Pass Findings\n${findingLines || '_None open._'}`,
    `## SQLite Memory Context Pack\n${opts.contextPack}`,
    steeringBlocks.length ? `## Operator Steering (high priority)\n${steeringBlocks.join('\n\n')}` : '',
    `## Available Human-Authored verifyProfiles (ONLY these keys may be placed in nextTask.verifyProfiles)\n${profileLines || '_None configured — leave verifyProfiles empty [] and place targeted test hints in suggestedChecks._'}`,
    `## Rules & Stop Rubric\n- Do NOT modify any files (strictly read-only).\n- Respect Non-Goals: never gold-plate or invent out-of-scope features.\n- You MUST output an entry in \`goalStatuses\` for EVERY active goal ID (${opts.activeGoals.map((g) => g.id).join(', ')}), with no duplicates and no unknown IDs.\n- Mandatory [must] goals may NEVER be marked "deferred".\n- Choose "goals_met" ONLY when EVERY [must] goal is "met" with concrete evidence (files/commits/tests), deterministic verification is green, and no blocking Code Review / Art Pass findings remain. Once those hold, prefer "goals_met" over low-value nit polishing.\n- Consecutive review/art-fix tasks so far: ${opts.consecutiveReviewFixCycles}/${opts.maxReviewFixCycles}.\n- When choosing "next_task": select ONE bounded, high-leverage task. Do NOT embed \`symphony-acceptance\` blocks or arbitrary shell commands (use allowlisted \`verifyProfiles\` and advisory \`suggestedChecks\` only). Choose recommendedRole: "art" for UI/visual/Art Pass tasks, "escalation" for deep architectural fixes, otherwise "workhorse".`,
    opts.readOnlyEvidenceMode ? 'All repository/shell tools are disabled; rely only on the evidence above.' : 'Inspect repository files read-only as needed to verify actual implementation state.',
    'Respond with ONLY a valid JSON object matching:\n{"decision":"next_task|goals_met|blocked","rationale":"...","goalStatuses":[{"id":"G01","status":"met|partial|unmet|deferred|blocked","evidence":"...","remaining":"..."}],"gaps":[{"key":"slug","goalIds":["G01"],"severity":"critical|high|medium|low","summary":"..."}],"nextTask":{"title":"...","origin":"goal_gap|code_review|art_pass","goalIds":["G01"],"gapKey":"slug","recommendedRole":"workhorse|art|escalation","addressesFindings":[],"verifyProfiles":[],"suggestedChecks":[],"specMarkdown":"## Goal\\n...\\n## Scope\\n...\\n## Done when\\n..."},"lookahead":[{"title":"...","goalIds":["G02"]}],"blockReason":"(only if blocked)"}',
  ].filter(Boolean).join('\n\n');
}

export interface RunGapAnalysisResult {
  ok: boolean;
  response?: GapAnalysisResponse;
  rawText: string;
  costUsd: number;
  error?: string;
}

/** Run Live Gap Analysis with strict schema + bijection validation and 1x read-only repair retry. */
export async function runLiveGapAnalysis(opts: {
  config: Config;
  runSession: AdvisorSessionRunner;
  prompt: string;
  validationCtx: GapValidationContext;
  taskId?: string;
}): Promise<RunGapAnalysisResult> {
  const { config, runSession, prompt, validationCtx } = opts;
  const taskId = opts.taskId ?? 'gap_analysis';
  let totalCost = 0;

  const first = await runSession({
    kind: 'gap_analysis',
    role: config.goals.plannerRole,
    prompt,
    taskId,
    timeoutMin: config.goals.timeoutMin,
  });
  totalCost += first.costUsd ?? 0;
  if (!first.ok) {
    return { ok: false, rawText: first.text, costUsd: totalCost, error: first.error ?? 'gap_analysis session unavailable' };
  }

  const v1 = parseAndValidateGapResponse(first.text, validationCtx);
  if (v1.ok) return { ok: true, response: v1.value, rawText: first.text, costUsd: totalCost };

  // 1x read-only schema/invariant repair retry citing the exact validation failures.
  const repairPrompt = [
    'Your previous Live Gap Analysis JSON failed strict validation. Fix ONLY the errors listed below and return a valid JSON object matching the exact schema. Do not modify any files.',
    `Validation errors:\n${v1.errors.map((e) => `- ${e}`).join('\n')}`,
    `Required active goal IDs (exact 1:1 bijection): ${validationCtx.activeGoals.map((g) => `${g.id} [${g.priority}]`).join(', ')}`,
    `Allowed verifyProfiles: ${validationCtx.allowedVerifyProfiles.join(', ') || '(none — use [])'}`,
    `Previous response:\n${first.text.slice(0, 12_000)}`,
  ].join('\n\n');

  const second = await runSession({
    kind: 'gap_analysis',
    role: config.goals.plannerRole,
    prompt: repairPrompt,
    taskId,
    timeoutMin: config.goals.timeoutMin,
  });
  totalCost += second.costUsd ?? 0;
  if (!second.ok) {
    return { ok: false, rawText: second.text, costUsd: totalCost, error: second.error ?? 'gap_analysis repair session unavailable' };
  }

  const v2 = parseAndValidateGapResponse(second.text, validationCtx);
  if (v2.ok) return { ok: true, response: v2.value, rawText: second.text, costUsd: totalCost };
  return {
    ok: false,
    rawText: second.text,
    costUsd: totalCost,
    error: `gap_analysis JSON remained invalid after 1 repair retry: ${v2.errors.join('; ')}`,
  };
}
