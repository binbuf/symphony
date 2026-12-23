import { spawn, spawnSync } from 'node:child_process';

export interface VerifyResult {
  ok: boolean;
  code: number | null;
  output: string;
}

function killTree(pid: number | undefined, child: ReturnType<typeof spawn>): void {
  if (!pid) { try { child.kill('SIGKILL'); } catch { /* ignore */ } return; }
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  }
}

/**
 * Run the task's verify command in the project root using asynchronous spawn so the daemon event
 * loop (and its SQLite heartbeat / control queue polling) stays responsive during long builds.
 */
export function runVerify(
  root: string,
  command: string,
  timeoutMs: number,
  extraEnv?: Record<string, string>,
  opts: { signal?: AbortSignal } = {},
): Promise<VerifyResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, {
        cwd: root,
        shell: true,
        env: { ...process.env, ...extraEnv },
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      resolve({ ok: false, code: null, output: `could not run verify command: ${(e as Error).message}` });
      return;
    }
    const chunks: string[] = [];
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (res: VerifyResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const onAbort = () => {
      killTree(child.pid, child);
      finish({ ok: false, code: null, output: `${chunks.join('').trim()}\n[verify aborted]`.trim() });
    };
    if (opts.signal?.aborted) { onAbort(); return; }
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => chunks.push(d));
    child.stderr?.on('data', (d: string) => chunks.push(d));
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, child);
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    child.on('error', (e) => {
      const output = `${chunks.join('').trim()}\n[verify could not run: ${e.message}]`.trim();
      finish({ ok: false, code: null, output });
    });
    child.on('close', (code) => {
      const output = chunks.join('').trim();
      if (timedOut) {
        finish({ ok: false, code: null, output: `${output}\n[verify timed out after ${Math.round(timeoutMs / 60_000)} min]`.trim() });
        return;
      }
      finish({ ok: code === 0, code, output });
    });
  });
}

/** Legacy synchronous variant, kept for tooling that cannot await (not used by the daemon). */
export function runVerifySync(root: string, command: string, timeoutMs: number, extraEnv?: Record<string, string>): VerifyResult {
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync(command, { cwd: root, shell: true, encoding: 'utf8', timeout: timeoutMs, env: { ...process.env, ...extraEnv } });
  } catch (e) {
    return { ok: false, code: null, output: `could not run verify command: ${(e as Error).message}` };
  }
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  const timedOut = r.error !== undefined && String((r.error as NodeJS.ErrnoException).code ?? '').includes('ETIMEDOUT');
  if (timedOut) return { ok: false, code: null, output: `${output}\n[verify timed out after ${Math.round(timeoutMs / 60_000)} min]`.trim() };
  if (r.error) return { ok: false, code: null, output: `${output}\n[verify could not run: ${r.error.message}]`.trim() };
  return { ok: r.status === 0, code: r.status, output };
}
