import { spawn, spawnSync } from 'node:child_process';
import { confirmTreeExit, terminateWindowsTree } from './process-tree.js';

export interface VerifyResult {
  attempt?: string;
  artifacts?: Record<string,string>;
  shutdownError?: string;
  ok: boolean;
  code: number | null;
  output: string;
}

/**
 * Run the task's verify command in the project root using asynchronous spawn so the daemon event
 * loop (and its SQLite heartbeat / control queue polling) stays responsive during long builds.
 */
export function runVerify(
  root: string,
  command: string | readonly string[],
  timeoutMs: number,
  extraEnv?: Record<string, string>,
  opts: { signal?: AbortSignal; replacementEnv?: NodeJS.ProcessEnv; onSpawn?: (pid: number) => void;
    onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void } = {},
): Promise<VerifyResult> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted) return resolve({ok: false, code: null, output: '[verify aborted]'});
    let child: ReturnType<typeof spawn>;
    try {
      const shell=typeof command==='string';
      child = spawn(shell?command:process.execPath,shell?[]:command, {
        cwd: root,
        shell: shell ? opts.replacementEnv?.ComSpec ?? true : false,
        env: opts.replacementEnv ?? { ...process.env, ...extraEnv },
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
    let aborted = false;
    let windows: ReturnType<typeof terminateWindowsTree> | undefined;
    let timer: NodeJS.Timeout | undefined;
    let escalation:NodeJS.Timeout|undefined;
    let shutdown:NodeJS.Timeout|undefined;
    const finish = (res: VerifyResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(escalation);
      clearTimeout(shutdown);
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const cancel = (timeout: boolean) => {
      if (aborted || timedOut || settled) return;
      timedOut = timeout;
      aborted = !timeout;
      if (!child.pid) return;
      if (process.platform === 'win32') windows = terminateWindowsTree(child.pid);
      else {
        // Let the Playwright owner close detached browser processes before escalation.
        const pid=child.pid;
        try {process.kill(-pid,'SIGTERM');} catch {child.kill('SIGTERM');}
        escalation=setTimeout(()=>{try {process.kill(-pid,'SIGKILL');} catch {/* already gone */}},3000);
      }
      shutdown=setTimeout(()=>{
        child.unref();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.stdin?.destroy();
        finish({ok:false,code:null,output:chunks.join('').trim(),shutdownError:windows?.error ?? 'Cannot confirm verify shutdown'});
      },9000);
    };
    const onAbort = () => cancel(false);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    let size = 0;
    const append = (stream: 'stdout' | 'stderr', d: string) => {
      if (size < 256000 || !opts.replacementEnv) chunks.push(d);
      size += d.length;
      try { opts.onOutput?.(stream, d); } catch { /* observation cannot change verification */ }
    };
    child.stdout?.on('data', d => append('stdout', d));
    child.stderr?.on('data', d => append('stderr', d));
    timer = setTimeout(() => cancel(true), Math.max(1, timeoutMs));
    timer.unref?.();
    child.on('error', (e) => {
      const output = `${chunks.join('').trim()}\n[verify could not run: ${e.message}]`.trim();
      finish({ ok: false, code: null, output, ...(child.pid?{shutdownError:e.message}:{}) });
    });
    child.on('close', async (code) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      const output = chunks.join('').trim();
      if (timedOut || aborted) {
        const detail = aborted ? 'aborted' : 'timed out after ' + Math.round(timeoutMs / 60000) + ' min';
        let shutdownError: string | undefined;
        try { if (child.pid) await confirmTreeExit(child.pid, windows); }
        catch (e) { shutdownError = (e as Error).message; }
        finish({ ok: false, code: null, output: `${output}\n[verify ${detail}]`.trim(), ...(shutdownError ? {shutdownError} : {}) });
        return;
      }
      finish({ ok: code === 0, code, output });
    });
    if (child.pid) {
      try { opts.onSpawn?.(child.pid); } catch { onAbort(); }
    }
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
