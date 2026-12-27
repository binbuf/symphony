import { existsSync } from 'node:fs';
import { findTaskSet, type CliOverrides, type Config, type ExecutionMode } from '../config.js';
import type { Paths } from '../paths.js';
import type { ModeScope } from '../store/index.js';
import { UsageError } from '../util.js';

export * from './parser.js';
export * from './design.js';
export * from './verify.js';
export * from './gap.js';
export * from './review.js';
export * from './stop.js';
export * from './loop.js';

/**
 * Resolve effective execution mode (`roadmap` | `goals`) with strict precedence:
 * CLI `--mode` / `--goals` > `taskSets[].mode` > `execution.mode` (default `roadmap`).
 * In `auto` mode, fails closed (exit 4) if both `ROADMAP.md` and `GOALS.md` exist or if neither exists.
 */
export function resolveExecutionMode(
  paths: Paths,
  config: Config,
  opts: { cli?: CliOverrides; taskSet?: string; allowMissing?: boolean } = {},
): ModeScope {
  const cliMode = opts.cli?.mode?.trim().toLowerCase();
  let configured: ExecutionMode;
  if (cliMode) {
    if (cliMode !== 'roadmap' && cliMode !== 'goals' && cliMode !== 'auto') {
      throw new UsageError(`--mode must be "roadmap", "goals", or "auto" (got ${JSON.stringify(opts.cli?.mode)})`, 4);
    }
    configured = cliMode;
  } else if (opts.cli?.goalsPath) {
    configured = 'goals';
  } else {
    const setCfg = opts.taskSet ? findTaskSet(config, opts.taskSet) : undefined;
    configured = setCfg?.mode ?? config.execution.mode ?? 'roadmap';
  }

  if (configured === 'roadmap' || configured === 'goals') return configured;

  const hasRoadmap = existsSync(paths.roadmap);
  const hasGoals = existsSync(paths.goals);
  if (hasRoadmap && hasGoals) {
    throw new UsageError(
      `execution.mode is "auto" but both ${paths.roadmap} and ${paths.goals} exist; set execution.mode to "roadmap" or "goals" in symphony.config.yaml or pass --mode roadmap|goals.`,
      4,
    );
  }
  if (hasGoals) return 'goals';
  if (hasRoadmap) return 'roadmap';
  if (opts.allowMissing) return 'roadmap';
  throw new UsageError(
    `execution.mode is "auto" and neither ${paths.roadmap} nor ${paths.goals} exists; run \`symphony init\` or \`symphony init --mode goals\`.`,
    4,
  );
}
