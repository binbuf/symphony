import { z } from 'zod';
import type { AdvisorSessionRunner } from '../advisor/index.js';
import type { Config, FindingSeverity } from '../config.js';
import { diffForReview } from '../ralph/executor.js';
import { extractStructuredJson } from '../ralph/boundary.js';
import type { GoalRow, ReviewFindingRow, ReviewPassKind, ReviewPassRow, SymphonyStore } from '../store/index.js';
import { nowIso, squash } from '../util.js';
import type { ParsedGoalsDoc } from './parser.js';

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export function isBlockingSeverity(severity: FindingSeverity, minBlocking: FindingSeverity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[minBlocking];
}

/** Expand `{a,b,c}` brace groups and compile a minimal glob pattern (`**`, `*`, `?`) to RegExp. */
function compileGlob(pattern: string): RegExp[] {
  const norm = pattern.replace(/\\/g, '/').trim();
  const brace = /\{([^{}]+)\}/.exec(norm);
  if (brace) {
    const parts = brace[1].split(',').map((s) => s.trim()).filter(Boolean);
    return parts.flatMap((p) => compileGlob(`${norm.slice(0, brace.index)}${p}${norm.slice(brace.index + brace[0].length)}`));
  }
  let re = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
      else { re += '.*'; i += 1; }
    } else if (ch === '*') {
      re += '[^/]*';
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  return [new RegExp(re, 'i')];
}

export function matchesAnyGlob(filePath: string, globs: string[]): boolean {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.?\//, '');
  for (const g of globs) {
    for (const re of compileGlob(g)) {
      if (re.test(norm)) return true;
    }
  }
  return false;
}

/** Determine whether Art Pass applies to a given file set / goal list. */
export function isArtPassApplicable(opts: {
  files: string[];
  pathGlobs: string[];
  goals: GoalRow[];
  targetGoalIds?: string[];
}): boolean {
  if (opts.files.some((f) => matchesAnyGlob(f, opts.pathGlobs))) return true;
  if (opts.targetGoalIds?.length) {
    const byId = new Map(opts.goals.map((g) => [g.id, g]));
    if (opts.targetGoalIds.some((id) => byId.get(id)?.tags.includes('art'))) return true;
  } else {
    if (opts.goals.some((g) => g.tags.includes('art'))) return true;
  }
  return false;
}

export interface ReviewPassOutput {
  verdict: 'clean' | 'minor_only' | 'needs_work';
  summary: string;
  resolvedFindingKeys: string[];
  newFindings: Array<{
    findingKey: string;
    severity: FindingSeverity;
    category: string;
    title: string;
    detail: string;
    files: string[];
    recommendation: string;
  }>;
}

const findingInputSchema = z.strictObject({
  findingKey: z.string().trim().min(1),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  category: z.string().trim().min(1).default('general'),
  title: z.string().trim().min(1),
  detail: z.string().trim().min(1),
  files: z.array(z.string().trim().min(1)).default([]),
  recommendation: z.string().trim().min(1),
});

const reviewOutputSchema = z.strictObject({
  verdict: z.enum(['clean', 'minor_only', 'needs_work']),
  summary: z.string().trim().min(1),
  resolvedFindingKeys: z.array(z.string().trim().min(1)).default([]),
  newFindings: z.array(findingInputSchema).default([]),
});

export function parseReviewPassOutput(rawText: string): { ok: true; value: ReviewPassOutput } | { ok: false; errors: string[] } {
  const extracted = extractStructuredJson(rawText);
  if (!extracted) return { ok: false, errors: ['review response did not contain a valid JSON object'] };
  const parsed = reviewOutputSchema.safeParse(extracted);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`),
    };
  }
  return { ok: true, value: parsed.data };
}

/**
 * Enqueue due post-task `review_passes` rows inside the SAME SQLite transaction that marks a
 * synthesized task `done` (eliminating any crash window between task completion and review scheduling).
 * Idempotent: skips passes already scheduled for `(sourceTaskId, passKind, reviewedTreeSha)`.
 */
export function enqueuePostTaskReviewsInTx(opts: {
  store: SymphonyStore;
  config: Config;
  runId: string;
  taskSet: string;
  cycleNum: number;
  tasksCompletedCount: number;
  sourceTaskId: string;
  baseSha: string;
  reviewedTreeSha: string;
  goalsSha256: string;
  designManifestSha256: string;
  changedFiles: string[];
  targetGoalIds: string[];
  activeGoals: GoalRow[];
}): ReviewPassRow[] {
  const { store, config } = opts;
  const created: ReviewPassRow[] = [];
  const existing = store.listReviewPasses({ taskSet: opts.taskSet, sourceTaskId: opts.sourceTaskId, reviewedTreeSha: opts.reviewedTreeSha });
  const hasPass = (kind: ReviewPassKind) => existing.some((p) => p.pass_kind === kind && p.status !== 'superseded');

  // 1. Code Review Pass
  const cr = config.goals.codeReview;
  if (cr.enabled && cr.cadence !== 'off' && !hasPass('code_review')) {
    const due = cr.cadence === 'every_task'
      || (cr.cadence === 'periodic' && opts.tasksCompletedCount % Math.max(1, cr.everyNTasks) === 0);
    if (due) {
      created.push(store.createReviewPass({
        runId: opts.runId,
        taskSet: opts.taskSet,
        cycleNum: opts.cycleNum,
        passKind: 'code_review',
        triggerReason: cr.cadence,
        sourceTaskId: opts.sourceTaskId,
        baseSha: opts.baseSha,
        reviewedTreeSha: opts.reviewedTreeSha,
        goalsSha256: opts.goalsSha256,
        designManifestSha256: opts.designManifestSha256,
        coveredFiles: opts.changedFiles,
        status: 'pending',
      }));
    }
  }

  // 2. Art Pass
  const art = config.goals.artPass;
  if (art.enabled && art.cadence !== 'off' && !hasPass('art_pass')) {
    const applicable = isArtPassApplicable({
      files: opts.changedFiles,
      pathGlobs: art.pathGlobs,
      goals: opts.activeGoals,
      targetGoalIds: opts.targetGoalIds,
    });
    if (art.cadence === 'every_task' || (art.cadence === 'periodic' && opts.tasksCompletedCount % Math.max(1, art.everyNTasks) === 0)) {
      created.push(store.createReviewPass({
        runId: opts.runId,
        taskSet: opts.taskSet,
        cycleNum: opts.cycleNum,
        passKind: 'art_pass',
        triggerReason: art.cadence,
        sourceTaskId: opts.sourceTaskId,
        baseSha: opts.baseSha,
        reviewedTreeSha: opts.reviewedTreeSha,
        goalsSha256: opts.goalsSha256,
        designManifestSha256: opts.designManifestSha256,
        coveredFiles: opts.changedFiles,
        status: 'pending',
      }));
    } else if (art.cadence === 'on_ui_touch') {
      created.push(store.createReviewPass({
        runId: opts.runId,
        taskSet: opts.taskSet,
        cycleNum: opts.cycleNum,
        passKind: 'art_pass',
        triggerReason: 'on_ui_touch',
        sourceTaskId: opts.sourceTaskId,
        baseSha: opts.baseSha,
        reviewedTreeSha: opts.reviewedTreeSha,
        goalsSha256: opts.goalsSha256,
        designManifestSha256: opts.designManifestSha256,
        coveredFiles: opts.changedFiles,
        status: applicable ? 'pending' : 'skipped',
        ...(applicable ? {} : { verdict: 'skipped_not_applicable', summary: 'no art/UI paths touched and no [art] goal targeted', completedAt: nowIso() }),
      }));
    }
  }

  return created;
}

export function buildReviewPassPrompt(opts: {
  pass: ReviewPassRow;
  goalsDoc: ParsedGoalsDoc;
  designContext: string;
  diff: string;
  openFindings: ReviewFindingRow[];
  minBlockingSeverity: FindingSeverity;
  readOnlyEvidenceMode: boolean;
}): string {
  const isArt = opts.pass.pass_kind === 'art_pass';
  const openText = opts.openFindings.map((f) =>
    `- ${f.finding_key} [${f.severity}] (${f.files.join(', ') || 'repo'}): ${f.title} — ${squash(f.detail, 200)}`,
  ).join('\n');

  return [
    isArt
      ? `You are conducting a strictly read-only holistic Art & UX Pass (pass #${opts.pass.id}, trigger=${opts.pass.trigger_reason}, tree=${opts.pass.reviewed_tree_sha.slice(0, 12)}).`
      : `You are conducting a strictly read-only holistic Code Review Pass (pass #${opts.pass.id}, trigger=${opts.pass.trigger_reason}, tree=${opts.pass.reviewed_tree_sha.slice(0, 12)}).`,
    isArt
      ? 'Audit visual hierarchy, layout ergonomics, responsiveness, typography, contrast/accessibility, micro-copy, empty/loading/error states, interactive craft, and alignment with the design docs.'
      : 'Audit cross-task architectural coherence, adherence to design docs & ADRs, abstraction boundaries, dead code/duplication, error-handling invariants, security/data integrity, and test depth.',
    `## GOALS.md\n${opts.goalsDoc.raw}`,
    `## Design Docs\n${opts.designContext}`,
    `## Covered Diff (excluding protected planning docs)\n${opts.diff.slice(0, 50_000) || '(no diff / holistic repo review)'}`,
    `## Currently Open ${opts.pass.pass_kind} Findings (report fixed ones in resolvedFindingKeys)\n${openText || '_None open._'}`,
    `Blocking severity threshold: "${opts.minBlockingSeverity}" and above block GOALS_MET.`,
    opts.readOnlyEvidenceMode
      ? 'All repository/shell tools are disabled; rely only on the evidence above.'
      : 'Do NOT modify files. Inspect repository files read-only as needed.',
    'Respond with ONLY a valid JSON object matching:\n{"verdict":"clean|minor_only|needs_work","summary":"...","resolvedFindingKeys":["old_key"],"newFindings":[{"findingKey":"stable-slug","severity":"critical|high|medium|low","category":"...","title":"...","detail":"...","files":["src/a.ts"],"recommendation":"..."}]}',
  ].join('\n\n');
}

export interface ExecuteReviewPassResult {
  ok: boolean;
  pass: ReviewPassRow;
  blockingOpenCount: number;
  costUsd: number;
  error?: string;
  haltCategory?: string;
}

/** Execute one pending durable `review_passes` row and atomically persist completion + findings. */
export async function executeReviewPass(opts: {
  root: string;
  store: SymphonyStore;
  config: Config;
  runSession: AdvisorSessionRunner;
  pass: ReviewPassRow;
  goalsDoc: ParsedGoalsDoc;
  designContext: string;
  commitTreeSha: string;
  protectedPaths: string[];
  readOnlyEvidenceMode: boolean;
}): Promise<ExecuteReviewPassResult> {
  const { store, config, pass } = opts;
  const isArt = pass.pass_kind === 'art_pass';
  const role = isArt ? config.goals.artPass.role : config.goals.codeReview.role;
  const minBlocking = isArt ? config.goals.artPass.minBlockingSeverity : config.goals.codeReview.minBlockingSeverity;
  const openBefore = store.listReviewFindings({ taskSet: pass.task_set, passKind: pass.pass_kind, status: 'open' });
  const diff = diffForReview(opts.root, pass.base_sha, opts.commitTreeSha, opts.protectedPaths);

  store.updateReviewPass(pass.id, { status: 'running' });

  const prompt = buildReviewPassPrompt({
    pass,
    goalsDoc: opts.goalsDoc,
    designContext: opts.designContext,
    diff,
    openFindings: openBefore,
    minBlockingSeverity: minBlocking,
    readOnlyEvidenceMode: opts.readOnlyEvidenceMode,
  });

  let totalCost = 0;
  const res = await opts.runSession({
    kind: pass.pass_kind,
    role,
    prompt,
    taskId: pass.source_task_id ?? pass.pass_kind,
    timeoutMin: config.goals.timeoutMin,
  });
  totalCost += res.costUsd ?? 0;

  if (!res.ok) {
    store.updateReviewPass(pass.id, { status: res.haltCategory === 'budget' ? 'pending' : 'failed', summary: res.error ?? 'review session unavailable' });
    return {
      ok: false,
      pass: store.getReviewPass(pass.id)!,
      blockingOpenCount: openBefore.filter((f) => isBlockingSeverity(f.severity, minBlocking)).length,
      costUsd: totalCost,
      error: res.error ?? `${pass.pass_kind} session unavailable`,
      ...(res.haltCategory ? { haltCategory: res.haltCategory } : {}),
    };
  }

  let parsed = parseReviewPassOutput(res.text);
  if (!parsed.ok) {
    const retry = await opts.runSession({
      kind: pass.pass_kind,
      role,
      prompt: `Your previous ${pass.pass_kind} JSON failed validation:\n${parsed.errors.map((e) => `- ${e}`).join('\n')}\nReturn ONLY a valid JSON object matching {verdict, summary, resolvedFindingKeys, newFindings}. Do not modify files.`,
      taskId: pass.source_task_id ?? pass.pass_kind,
      timeoutMin: config.goals.timeoutMin,
    });
    totalCost += retry.costUsd ?? 0;
    if (!retry.ok) {
      store.updateReviewPass(pass.id, { status: retry.haltCategory === 'budget' ? 'pending' : 'failed', summary: retry.error ?? 'review repair session unavailable' });
      return {
        ok: false,
        pass: store.getReviewPass(pass.id)!,
        blockingOpenCount: openBefore.filter((f) => isBlockingSeverity(f.severity, minBlocking)).length,
        costUsd: totalCost,
        error: retry.error ?? `${pass.pass_kind} repair session unavailable`,
        ...(retry.haltCategory ? { haltCategory: retry.haltCategory } : {}),
      };
    }
    parsed = parseReviewPassOutput(retry.text);
  }

  if (!parsed.ok) {
    store.updateReviewPass(pass.id, { status: 'failed', summary: `invalid review JSON: ${parsed.errors.join('; ')}` });
    return {
      ok: false,
      pass: store.getReviewPass(pass.id)!,
      blockingOpenCount: openBefore.filter((f) => isBlockingSeverity(f.severity, minBlocking)).length,
      costUsd: totalCost,
      error: `invalid ${pass.pass_kind} JSON after retry: ${parsed.errors.join('; ')}`,
    };
  }

  const out = parsed.value;
  let blockingOpenCount = 0;

  store.transaction(() => {
    let resolvedCount = 0;
    for (const key of out.resolvedFindingKeys) {
      if (store.resolveReviewFinding(pass.task_set, pass.pass_kind, key, pass.source_task_id, 'resolved')) {
        resolvedCount += 1;
      }
    }
    let newCount = 0;
    for (const f of out.newFindings) {
      const up = store.upsertReviewFinding({
        runId: pass.run_id,
        reviewPassId: pass.id,
        taskSet: pass.task_set,
        cycleNum: pass.cycle_num,
        passKind: pass.pass_kind,
        reviewedTreeSha: pass.reviewed_tree_sha,
        sourceTaskId: pass.source_task_id,
        findingKey: f.findingKey,
        severity: f.severity,
        category: f.category,
        title: f.title,
        detail: f.detail,
        files: f.files,
        recommendation: f.recommendation,
        status: 'open',
      });
      if (up.created) newCount += 1;
      // Mirror critical/high findings into SQLite knowledge_notes (FTS5 indexed for Ralph Context Packs).
      if (isBlockingSeverity(f.severity, minBlocking)) {
        store.addNote({
          taskSet: pass.task_set,
          taskId: pass.source_task_id,
          category: pass.pass_kind,
          title: `[${f.severity}] ${f.title}`,
          content: `${f.detail}\nRecommendation: ${f.recommendation}`,
          scopePaths: f.files,
          tags: [pass.pass_kind, f.severity, f.findingKey],
          importance: 3,
        });
      }
    }

    const openNow = store.listReviewFindings({ taskSet: pass.task_set, passKind: pass.pass_kind, status: 'open' });
    blockingOpenCount = openNow.filter((f) => isBlockingSeverity(f.severity, minBlocking)).length;
    const verdict = blockingOpenCount > 0 ? 'needs_work' : (openNow.length > 0 ? (out.verdict === 'clean' ? 'minor_only' : out.verdict) : out.verdict);

    store.updateReviewPass(pass.id, {
      status: 'completed',
      verdict,
      findings_new: newCount,
      findings_resolved: resolvedCount,
      blocking_open_count: blockingOpenCount,
      summary: out.summary,
      completed_at: nowIso(),
    });
  });

  return {
    ok: true,
    pass: store.getReviewPass(pass.id)!,
    blockingOpenCount,
    costUsd: totalCost,
  };
}

/** Count currently open blocking findings across both Code Review and Art Pass. */
export function openBlockingFindings(store: SymphonyStore, taskSet: string, config: Config): ReviewFindingRow[] {
  const crOpen = store.listReviewFindings({ taskSet, passKind: 'code_review', status: 'open' })
    .filter((f) => isBlockingSeverity(f.severity, config.goals.codeReview.minBlockingSeverity));
  const artOpen = store.listReviewFindings({ taskSet, passKind: 'art_pass', status: 'open' })
    .filter((f) => isBlockingSeverity(f.severity, config.goals.artPass.minBlockingSeverity));
  return [...crOpen, ...artOpen];
}
