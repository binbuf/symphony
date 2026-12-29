import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export interface UsageSample {
  cpu: number; // cumulative seconds across living processes
  mib: number;
  check?: string;
}

// Only return accounting data and recognized validator basenames. No command
// lines, arguments or environment variables leave the Windows sampler.
function windowsSample(pid: number) {
  return [
    "$ErrorActionPreference='Stop'",
    "$rows=Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,UserModeTime,KernelModeTime,WorkingSetSize",
    "$ids=@(" + pid + ")",
    "for($i=0; $i -lt $ids.Count; $i++){foreach($p in $rows){if($p.ParentProcessId -eq $ids[$i] -and $p.ProcessId -ne $PID -and $p.ProcessId -notin $ids){$ids += $p.ProcessId}}}",
    "foreach($p in $rows){if($p.ProcessId -in $ids){",
    "$label='-'",
    "if($p.Name -like 'Godot*.exe'){",
    "$cmd=(Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ProcessId) -Property CommandLine).CommandLine",
    "if($cmd -match '/((?:validate|test|check)_[a-z0-9_]+)\\.gd\\b'){$label=$Matches[1]}",
    "}",
    '"$($p.ProcessId) $($p.ParentProcessId) $([long]($p.UserModeTime+$p.KernelModeTime)) $($p.WorkingSetSize) $label"',
    "}}",
  ].join('\n');
}

export function readUsage(pid: number, text: string, windows: boolean): UsageSample | undefined {
  const rows = text.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/));
  const members = new Set([pid]);
  if (!rows.some(([id]) => Number(id) === pid)) return;
  for (const parent of members) {
    for (const [id, ppid] of rows) if (Number(ppid) === parent) members.add(Number(id));
  }
  let cpu = 0, bytes = 0, check: string | undefined;
  for (const [id, , time, rss, label] of rows) {
    if (!members.has(Number(id))) continue;
    if (windows) {
      cpu += Number(time) / 1e7;
      bytes += Number(rss);
      if (/^(validate|test|check)_\w{1,80}$/.test(label)) check = label;
    } else {
      const [clock, days = '0'] = time.split('-').reverse();
      cpu += Number(days) * 86400 + clock.split(':').reduce((v, s) => v * 60 + Number(s), 0);
      bytes += Number(rss) * 1024;
    }
  }
  if (Number.isFinite(cpu + bytes)) return { cpu, mib: Math.round(bytes / 1048576), check };
}

export async function sampleUsage(pid: number): Promise<UsageSample | undefined> {
  if (!Number.isSafeInteger(pid) || pid < 1) return;
  const windows = process.platform === 'win32';
  const [command, args] = windows
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsSample(pid)]] as const
    : ['ps', ['-axo', 'pid=,ppid=,time=,rss=']] as const;
  try {
    const { stdout } = await run(command, args, { timeout: 5000, windowsHide: true, encoding: 'utf8' });
    return readUsage(pid, stdout, windows);
  } catch { return undefined; }
}
