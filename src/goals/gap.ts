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
  selectionRationale: string;
  alternativesDeferred: string;
  dependencies: string[];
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
  blockScope?: 'global' | 'local';
  blockReason?: string;
  resumeInstructions?: string;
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
  selectionRationale: z.string().trim().min(5),
  alternativesDeferred: z.string().trim().min(5),
  dependencies: z.array(z.string().trim().min(1)).default([]),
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
  blockScope: z.enum(['global', 'local']).optional(),
  blockReason: z.string().optional(),
  resumeInstructions: z.string().trim().optional(),
});

export interface GapValidationContext {
  activeGoals: GoalRow[];
  allowedVerifyProfiles: string[];
  openFindingKeys?: Set<string>;
  openFindingKinds?: Map<string, 'code_review' | 'art_pass'>;
}

/**
 * Validate that a synthesized task's `specMarkdown` contains non-empty `## Goal`, `## Scope`,
 * and `## Done when` sections (ignoring fenced code blocks).
 */
export function validateTaskSpecMarkdown(specMarkdown: string): string[] {
  const sections = new Map<'goal' | 'scope' | 'done_when', string[]>();
  let current: 'goal' | 'scope' | 'done_when' | undefined;
  let fenceChar: '`' | '~' | undefined;
  let fenceLen = 0;

  for (const line of specMarkdown.split(/\r\n|\n/)) {
    const trimmed = line.trimStart();
    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      if (!fenceChar) {
        fenceChar = fence[1][0] as '`' | '~';
        fenceLen = fence[1].length;
      } else if (fence[1][0] === fenceChar && fence[1].length >= fenceLen && trimmed.slice(fence[1].length).trim() === '') {
        fenceChar = undefined;
        fenceLen = 0;
      }
      if (current) sections.get(current)!.push(line);
      continue;
    }
    if (!fenceChar) {
      const h = /^#{2,3}[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(trimmed);
      if (h) {
        const heading = h[1].trim();
        if (/^goal\b/i.test(heading)) current = 'goal';
        else if (/^scope\b/i.test(heading)) current = 'scope';
        else if (/^(?:done\s+when|completion\s+criteria|acceptance(?:\s+criteria)?)\b/i.test(heading)) current = 'done_when';
        else current = undefined;
        if (current && !sections.has(current)) sections.set(current, []);
        continue;
      }
    }
    if (current) sections.get(current)!.push(line);
  }

  const substantive = (lines: string[] | undefined): string => {
    if (!lines) return '';
    return lines
      .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s*(?:\[[ xX]\]\s*)?/, '').trim())
      .filter(Boolean)
      .join(' ')
      .trim();
  };

  const errors: string[] = [];
  if (substantive(sections.get('goal')).length < 5) {
    errors.push('nextTask.specMarkdown must include a non-empty "## Goal" section');
  }
  if (substantive(sections.get('scope')).length < 5) {
    errors.push('nextTask.specMarkdown must include a non-empty "## Scope" section');
  }
  if (substantive(sections.get('done_when')).length < 5) {
    errors.push('nextTask.specMarkdown must include a non-empty "## Done when" section with concrete completion criteria');
  }
  return errors;
}

/**
 * Strictly validate a Gap Analysis response:
 * 1. Valid JSON matching strict Zod schema (no raw shell command field permitted).
 * 2. Exact 1:1 bijection between `goalStatuses` and `activeGoals` (no omitted, duplicate, unknown, or superseded IDs).
 * 3. `must` goals may NEVER be marked `deferred`.
 * 4. `decision === 'goals_met'` requires EVERY active `must` goal to be `met` with non-empty `evidence`.
 * 5. `decision === 'next_task'` requires a complete `specMarkdown` (`## Goal`, `## Scope`, `## Done when`),
 *    recognized `goalIds`, valid `openFindingKeys` references, traceability to `gaps` (or valid findings),
 *    and allowlisted `verifyProfiles`.
 * 6. `decision === 'blocked'` requires a non-empty `blockReason` and forbids stopping the whole run
 *    for a local blocker while independent `[must]` goals remain actionable (`unmet`/`partial`).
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
  const statusById = new Map<string, AssessedGoalEntry>();
  const seen = new Set<string>();

  for (const gs of data.goalStatuses) {
    if (seen.has(gs.id)) {
      errors.push(`goalStatuses contains duplicate goal id "${gs.id}"`);
      continue;
    }
    seen.add(gs.id);
    statusById.set(gs.id, gs);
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
      const entry = statusById.get(g.id);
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
      // Enforce valid open finding references whenever openFindingKeys is provided.
      if (ctx.openFindingKeys) {
        for (const fk of nt.addressesFindings) {
          if (!ctx.openFindingKeys.has(fk)) {
            errors.push(`nextTask.addressesFindings references unknown or non-open finding "${fk}"`);
          }
        }
      }
      // Enforce traceability to identified gaps (or open review findings for review-fix tasks)
      // AND require matching gap-to-goal associations.
      const gapByKey = new Map(data.gaps.map((g) => [g.key, g]));
      const matchedGap = gapByKey.get(nt.gapKey);
      const validFindings = nt.addressesFindings.length > 0
        && (!ctx.openFindingKeys || nt.addressesFindings.every((fk) => ctx.openFindingKeys!.has(fk)));

      if (nt.origin === 'goal_gap') {
        if (!nt.goalIds.length) {
          errors.push('nextTask with origin "goal_gap" must reference at least one active goalId; finding-only tasks must use origin "code_review" or "art_pass"');
        }
        if (!matchedGap) {
          errors.push(`nextTask.gapKey "${nt.gapKey}" must trace to an entry in "gaps"`);
        } else if (nt.goalIds.length > 0) {
          if (!matchedGap.goalIds.length) {
            errors.push(`gap "${matchedGap.key}" referenced by nextTask must declare matching goalIds`);
          } else {
            const gapGoalSet = new Set(matchedGap.goalIds);
            const mismatched = nt.goalIds.filter((gid) => !gapGoalSet.has(gid));
            if (mismatched.length > 0) {
              errors.push(`nextTask.goalIds (${mismatched.join(', ')}) do not match gap "${matchedGap.key}" goalIds (${matchedGap.goalIds.join(', ')})`);
            }
          }
        }
        if (nt.goalIds.length > 0 && nt.goalIds.every((gid) => statusById.get(gid)?.status === 'met')) {
          errors.push(`nextTask targets only goals already marked "met" (${nt.goalIds.join(', ')})`);
        } else if (
          nt.goalIds.length > 0
          && !nt.goalIds.every((gid) => statusById.get(gid)?.status === 'blocked')
          && !nt.goalIds.some((gid) => {
            const st = statusById.get(gid)?.status;
            return st === 'unmet' || st === 'partial';
          })
        ) {
          errors.push(`nextTask with origin "goal_gap" must target at least one actionable ("unmet" or "partial") goal (${nt.goalIds.join(', ')})`);
        }
      } else {
        // code_review / art_pass task must trace to valid open findings of matching pass kind.
        if (!validFindings) {
          errors.push(`nextTask with origin "${nt.origin}" must reference at least one valid open finding in addressesFindings`);
        } else if (ctx.openFindingKinds) {
          const hasMatchingKind = nt.addressesFindings.some((fk) => ctx.openFindingKinds!.get(fk) === nt.origin);
          if (!hasMatchingKind) {
            errors.push(`nextTask with origin "${nt.origin}" must reference at least one open "${nt.origin}" finding`);
          }
        }
        if (!matchedGap && !nt.addressesFindings.includes(nt.gapKey)) {
          errors.push(`nextTask.gapKey "${nt.gapKey}" must match an entry in "gaps" or "addressesFindings"`);
        }
        if (matchedGap && matchedGap.goalIds.length > 0 && nt.goalIds.length > 0) {
          const gapGoalSet = new Set(matchedGap.goalIds);
          const mismatched = nt.goalIds.filter((gid) => !gapGoalSet.has(gid));
          if (mismatched.length > 0) {
            errors.push(`nextTask.goalIds (${mismatched.join(', ')}) do not match gap "${matchedGap.key}" goalIds (${matchedGap.goalIds.join(', ')})`);
          }
        }
      }

      // Reject tasks targeting exclusively blocked goals unless backed by an actionable open review finding remediation.
      if (nt.goalIds.length > 0 && nt.goalIds.every((gid) => statusById.get(gid)?.status === 'blocked')) {
        const hasActionableRemediation = nt.origin !== 'goal_gap' && validFindings;
        if (!hasActionableRemediation) {
          errors.push(
            `nextTask targets exclusively blocked goal(s) (${nt.goalIds.join(', ')}) without an actionable remediation; choose an independent actionable goal, reclassify the goal as "unmet"/"partial" if actionable now, or return decision "blocked" if no productive work remains`,
          );
        }
      }
      // Enforce substantive specMarkdown sections (`## Goal`, `## Scope`, `## Done when`).
      errors.push(...validateTaskSpecMarkdown(nt.specMarkdown));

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
    if (data.blockScope === 'local') {
      errors.push('decision "blocked" cannot use blockScope "local": mark only the blocked goal(s) as "blocked" in goalStatuses and return decision "next_task" for independent remaining work');
    }
    const remainingActionableMust = ctx.activeGoals
      .filter((g) => g.priority === 'must')
      .filter((g) => {
        const st = statusById.get(g.id)?.status;
        return st === 'unmet' || st === 'partial';
      })
      .map((g) => g.id);
    if (remainingActionableMust.length > 0 && data.blockScope !== 'global') {
      errors.push(
        `decision "blocked" rejected while independent [must] goal(s) remain actionable (${remainingActionableMust.join(', ')}): either emit "next_task" for independent work (keeping locally blocked goals marked "blocked"), or explicitly set "blockScope": "global" if a shared blocker prevents ALL remaining goals from proceeding`,
      );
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
  latestVerifySummary?: string;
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
    (opts.latestVerifySummary || opts.baselineVerifySummary)
      ? `## Latest Verification Evidence\n${opts.latestVerifySummary ?? opts.baselineVerifySummary}`
      : '',
    `## Synthesized Task History\n${historyLines || '_No tasks executed yet._'}`,
    `## Recent Durable Review Passes\n${reviewLines || '_None yet._'}`,
    `## Open Code Review & Art Pass Findings\n${findingLines || '_None open._'}`,
    `## SQLite Memory Context Pack\n${opts.contextPack}`,
    steeringBlocks.length ? `## Operator Steering (high priority)\n${steeringBlocks.join('\n\n')}` : '',
    `## Available Human-Authored verifyProfiles (ONLY these keys may be placed in nextTask.verifyProfiles)\n${profileLines || '_None configured — leave verifyProfiles empty [] and place targeted test hints in suggestedChecks._'}`,
    `## Rules & Stop Rubric\n- Do NOT modify any files (strictly read-only).\n- Respect Non-Goals: never gold-plate or invent out-of-scope features.\n- You MUST output an entry in \`goalStatuses\` for EVERY active goal ID (${opts.activeGoals.map((g) => g.id).join(', ')}), with no duplicates and no unknown IDs.\n- Mandatory [must] goals may NEVER be marked "deferred".\n- Choose "goals_met" ONLY when EVERY [must] goal is "met" with concrete evidence (files/commits/tests), deterministic verification is green, and no blocking Code Review / Art Pass findings remain. Once those hold, prefer "goals_met" over low-value nit polishing.\n- HITL / Blocking discipline: if only SOME goals are blocked on human input, mark those specific goal(s) "blocked" in \`goalStatuses\` and return \`decision: "next_task"\` to continue independent productive work. Choose \`decision: "blocked"\` ONLY when NO independent productive work remains (\`blockScope: "global"\`) and provide exact \`blockReason\` and \`resumeInstructions\`.\n- Consecutive review/art-fix tasks so far: ${opts.consecutiveReviewFixCycles}/${opts.maxReviewFixCycles}.\n- When choosing "next_task":\n  * Select ONE bounded, highest-leverage task whose \`gapKey\` matches an item in \`gaps\` with matching \`goalIds\` (and whose \`addressesFindings\` contains only open finding keys above). Never target exclusively \`blocked\` goals without an actionable review-finding remediation.\n  * REQUIRED: provide non-empty \`selectionRationale\` (why this is the highest-value next action) AND \`alternativesDeferred\` (why independent unmet goals/gaps were deferred, or "None — only remaining actionable gap"), plus \`dependencies\` for prerequisite modules/goals.\n  * Write a detailed \`specMarkdown\` with non-empty \`## Goal\`, \`## Scope\`, and \`## Done when\` sections (concrete, testable completion criteria).\n  * Do NOT embed \`symphony-acceptance\` blocks or arbitrary shell commands (use allowlisted \`verifyProfiles\` and advisory \`suggestedChecks\` only).\n  * Choose recommendedRole: "art" for UI/visual/Art Pass tasks, "escalation" for deep architectural fixes, otherwise "workhorse".`,
    opts.readOnlyEvidenceMode ? 'All repository/shell tools are disabled; rely only on the evidence above.' : 'Inspect repository files read-only as needed to verify actual implementation state.',
    'Respond with ONLY a valid JSON object matching:\n{"decision":"next_task|goals_met|blocked","rationale":"...","goalStatuses":[{"id":"G01","status":"met|partial|unmet|deferred|blocked","evidence":"...","remaining":"..."}],"gaps":[{"key":"slug","goalIds":["G01"],"severity":"critical|high|medium|low","summary":"..."}],"nextTask":{"title":"...","origin":"goal_gap|code_review|art_pass","goalIds":["G01"],"gapKey":"slug","recommendedRole":"workhorse|art|escalation","addressesFindings":[],"verifyProfiles":[],"suggestedChecks":[],"selectionRationale":"Why this is the highest-value next action","alternativesDeferred":"Why other unmet gaps were deferred","dependencies":[],"specMarkdown":"## Goal\\n...\\n## Scope\\n...\\n## Done when\\n..."},"lookahead":[{"title":"...","goalIds":["G02"]}],"blockScope":"global","blockReason":"(only if blocked)","resumeInstructions":"(exact steps for the operator before re-running)"}',
  ].filter(Boolean).join('\n\n');
}

export interface RunGapAnalysisResult {
  ok: boolean;
  response?: GapAnalysisResponse;
  rawText: string;
  costUsd: number;
  error?: string;
  haltCategory?: string;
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
    return {
      ok: false,
      rawText: first.text,
      costUsd: totalCost,
      error: first.error ?? 'gap_analysis session unavailable',
      ...(first.haltCategory ? { haltCategory: first.haltCategory } : {}),
    };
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
    return {
      ok: false,
      rawText: second.text,
      costUsd: totalCost,
      error: second.error ?? 'gap_analysis repair session unavailable',
      ...(second.haltCategory ? { haltCategory: second.haltCategory } : {}),
    };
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
