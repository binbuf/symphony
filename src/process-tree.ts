import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Capture descendants while their parent still exists. After termination Windows
 * cannot reliably reconstruct a tree from the former leader's PID. */
export function terminateWindowsTree(pid: number): { members: number[]; error?: string } {
  const snapshot = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }",
  ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const children = new Map<number, number[]>();
  for (const line of (snapshot.stdout ?? '').trim().split(/\r?\n/)) {
    if (!/^\d+ \d+$/.test(line)) continue;
    const [child, parent] = line.split(' ').map(Number);
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const members = new Set([pid]);
  for (const parent of members) {
    for (const child of children.get(parent) ?? []) members.add(child);
  }
  const result = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  const error = result.status !== 0
    ? `taskkill for ${pid} failed: ${result.error?.message || result.stderr?.trim() || result.status}`
    : snapshot.status !== 0 || !children.size ? `Could not inspect descendants of ${pid}` : undefined;
  return { members: [...members], error };
}

/** Unix providers have their own process group. Check it even if its leader exited. */
export async function confirmTreeExit(pid: number, windows?: ReturnType<typeof terminateWindowsTree>): Promise<void> {
  const deadline = Date.now() + 3000;
  while (true) {
    const exited = windows ? windows.members.every(gone) : gone(pid) && gone(-pid);
    if (exited) break;
    if (Date.now() >= deadline) throw new Error(`Process tree ${pid} still active or inaccessible`);
    await delay(50);
  }
  if (windows?.error) throw new Error(windows.error);
}
