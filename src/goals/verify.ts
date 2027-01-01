import { inferVerifyCommand, type Config } from '../config.js';
import type { ParsedGoalsDoc } from './parser.js';

export interface VerifyStep {
  label: string;
  command: string;
  timeoutMin: number;
  source: 'config' | 'goals front matter' | 'package.json' | 'verify.profiles';
}

export interface GoalVerifyPlan {
  /** Mandatory global baseline steps (never bypassed by task profiles). */
  baseline: VerifyStep[];
  /** Optional child-only check. Never part of the parent plan. */
  intermediate?: VerifyStep;
  /** Additive allowlisted profile steps requested by the task. */
  profiles: VerifyStep[];
  /** Ordered full plan: baseline first, then additive profiles. */
  all: VerifyStep[];
}

/**
 * Build a strictly human-authored additive verification plan for `goals` mode.
 *
 * Authority rules:
 * 1. Global baseline verify runs first and is NEVER replaced by per-task selections:
 *    - `config.verify.command` (when non-empty), PLUS
 *    - `GOALS.md` front matter `verify` (when non-empty and distinct), OR
 *    - inferred `package.json` `npm test` (only when neither is set and `verify.infer: true`).
 * 2. Task `verifyProfiles` are looked up strictly from human-authored `config.verify.profiles`
 *    and run strictly AFTER baseline steps. Arbitrary LLM-generated shell strings are never executed.
 */
export function resolveGoalVerifyPlan(
  config: Config,
  root: string,
  opts: { goalsDoc?: ParsedGoalsDoc; verifyProfiles?: string[] } = {},
): GoalVerifyPlan {
  const baseline: VerifyStep[] = [];
  const seen = new Set<string>();
  const addStep = (target: VerifyStep[], label: string, command: string, source: VerifyStep['source']) => {
    const cmd = command.trim();
    if (!cmd || seen.has(cmd)) return;
    seen.add(cmd);
    target.push({ label, command: cmd, timeoutMin: config.verify.timeoutMin, source });
  };

  if (config.verify.command.trim()) {
    addStep(baseline, 'global verify', config.verify.command, 'config');
  }
  if (opts.goalsDoc?.frontMatter.verify?.trim()) {
    addStep(baseline, 'GOALS.md verify', opts.goalsDoc.frontMatter.verify, 'goals front matter');
  }
  if (!baseline.length && config.verify.infer) {
    const inferred = inferVerifyCommand(root);
    if (inferred) addStep(baseline, 'inferred verify', inferred, 'package.json');
  }

  const profiles: VerifyStep[] = [];
  for (const name of opts.verifyProfiles ?? []) {
    const cmd = config.verify.profiles[name];
    if (typeof cmd !== 'string' || !cmd.trim()) throw new Error('Required verify profile unavailable: ' + name);
    addStep(profiles, `profile:${name}`, cmd, 'verify.profiles');
  }

  // An explicit front-matter check applies to every slice, even when
  // deduplicated against the configured baseline. Leave that contract intact.
  const intermediate = config.execution.profile === 'standard' && config.verify.command.trim() &&
    !opts.goalsDoc?.frontMatter.verify?.trim() && config.verify.intermediateCommand?.trim();
  return {
    ...(intermediate ? { intermediate: { label: 'intermediate check', command: intermediate,
      timeoutMin: config.verify.timeoutMin, source: 'config' as const } } : {}),
    baseline,
    profiles,
    all: [...baseline, ...profiles],
  };
}

/**
 * True when at least one human-authored blocking deterministic check is configured
 * (baseline or required profile, or a blocking non-diff/non-human gate
 * on global acceptance or a mandatory `[must]` goal).
 */
export function hasDeterministicStopVerification(
  plan: GoalVerifyPlan,
  goalsDoc: ParsedGoalsDoc,
): boolean {
  if (plan.all.length > 0) return true;
  const hasBlockingDetGate = (spec?: { criteria: Array<{ blocking?: boolean; gates: Array<{ kind: string }> }> }): boolean =>
    Boolean(spec?.criteria.some((c) => c.blocking !== false && c.gates.some((g) => g.kind !== 'diff' && g.kind !== 'human')));
  if (hasBlockingDetGate(goalsDoc.globalAcceptance)) return true;
  return goalsDoc.goals.some((g) => g.priority === 'must' && hasBlockingDetGate(g.acceptance));
}
