import type { Logger } from '../logger.js';
import type { Paths } from '../paths.js';
import { attachCommand, runTui } from './index.js';

export interface AttachOptions {
  paths: Paths;
  log: Logger;
  runId?: string;
  taskSet?: string;
}

/** Legacy entry point used by the CLI: attach the Ink TUI to the live (or latest) run. */
export async function runAttach(opts: AttachOptions): Promise<number> {
  return attachCommand(opts.paths, opts.log, opts.runId, opts.taskSet);
}

export { runTui };
