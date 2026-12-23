import { execFileSync } from 'node:child_process';

/**
 * Lightweight repo map for the Context Pack (`context.repoMap`): tracked files (or a shallow
 * directory listing outside git), capped to a compact token budget.
 */
export function buildRepoMap(root: string, maxChars = 3000): string {
  let files: string[] = [];
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    files = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    try {
      const out = execFileSync('find', ['.', '-maxdepth', '3', '-type', 'f'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      files = out.split(/\r?\n/).map((l) => l.replace(/^\.\//, '').trim()).filter(Boolean);
    } catch { files = []; }
  }
  if (!files.length) return '(repo map unavailable)';
  const shown: string[] = [];
  let size = 0;
  for (const f of files) {
    if (f.startsWith('.symphony/') || f.startsWith('node_modules/') || f.startsWith('dist/')) continue;
    if (size + f.length + 1 > maxChars) break;
    shown.push(f);
    size += f.length + 1;
  }
  const omitted = files.length - shown.length;
  return `${shown.join('\n')}${omitted > 0 ? `\n… ${omitted} more tracked file(s)` : ''}`;
}
