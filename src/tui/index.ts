import React from 'react';
import { render } from 'ink';
import { pidAlive, readDaemonLock } from '../daemon/lock.js';
import type { Logger } from '../logger.js';
import type { Paths } from '../paths.js';
import { openStore, type SymphonyStore } from '../store/index.js';
import { App, StopModal, type StopAction } from './app.js';

export { App, StopModal, type StopAction } from './app.js';

const ALT_SCREEN_ON = '\x1b[?1049h';
const ALT_SCREEN_OFF = '\x1b[?1049l';
const CURSOR_SHOW = '\x1b[?25h';

export interface TuiOptions {
  paths: Paths;
  store?: SymphonyStore;
  runId?: string;
  taskSet?: string;
  log?: Logger;
  /** Disable alternate-screen escape sequences in tests that render to a plain string stream. */
  alternateScreen?: boolean;
  /** Override stdout writer (defaults to process.stdout). */
  write?: (chunk: string) => void;
  pollMs?: number;
}

export interface TuiResult {
  detached: boolean;
  runId?: string;
  message?: string;
}

function describeRun(store: SymphonyStore, paths: Paths, runId?: string, taskSet?: string): { runId?: string; pid?: number; task?: string; status?: string } {
  const lock = readDaemonLock(paths);
  const id = runId ?? store.latestRun(taskSet)?.id;
  const run = id ? store.getRun(id) : undefined;
  const tasks = run ? store.listTasks(run.task_set) : [];
  const running = tasks.find((t) => ['running', 'advising', 'verifying'].includes(t.status));
  return {
    ...(id ? { runId: id } : {}),
    pid: lock && lock.runId === id ? lock.pid : undefined,
    task: running?.id ?? run?.current_task_id ?? undefined,
    status: run?.status,
  };
}

/** Render the Ink attach client with alternate-screen enter/restore and detach-only exit. */
export async function runTui(opts: TuiOptions): Promise<TuiResult> {
  const ownStore = !opts.store;
  const store = opts.store ?? openStore(opts.paths);
  const write = opts.write ?? ((chunk: string) => { process.stdout.write(chunk); });
  const useAlt = opts.alternateScreen === true
    ? true
    : opts.alternateScreen === false
      ? false
      : (process.stdout.isTTY === true || opts.write !== undefined);
  let detached = false;
  let displayedId = opts.runId;
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    if (useAlt) write(`${ALT_SCREEN_OFF}${CURSOR_SHOW}`);
  };
  const onSignal = () => {
    detached = true;
    restore();
    process.exit(0);
  };
  try {
    if (useAlt) write(ALT_SCREEN_ON);
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    process.once('SIGHUP', onSignal);
    const app = render(
      React.createElement(App, {
        store,
        paths: opts.paths,
        runId: opts.runId,
        taskSet: opts.taskSet,
        pollMs: opts.pollMs,
        onDetach: id => { detached = true; displayedId = id; },
      }),
      { exitOnCtrlC: false, patchConsole: false },
    );
    await app.waitUntilExit();
    restore();
    const info = describeRun(store, opts.paths, displayedId, opts.taskSet);
    const live = info.pid !== undefined && pidAlive(info.pid);
    let message: string;
    if (live) {
      const where = info.task ? `, ${info.task} running` : '';
      message = `Detached from symphony daemon (run ${info.runId}, pid ${info.pid}${where}). Re-attach: symphony attach · Stop: symphony stop`;
    } else {
      message = `Detached from Symphony view (run ${info.runId ?? 'none'}${info.status ? `, ${info.status}` : ''}). Re-attach: symphony attach · Stop: symphony stop`;
    }
    opts.log?.plain(message);
    if (!opts.log) process.stdout.write(`${message}\n`);
    return { detached, ...(info.runId ? { runId: info.runId } : {}), message };
  } catch (e) {
    restore();
    throw e;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
    if (ownStore) store.close();
  }
}

export async function attachCommand(paths: Paths, log: Logger, runId?: string, taskSet?: string): Promise<number> {
  await runTui({ paths, log, runId, taskSet });
  return 0;
}
