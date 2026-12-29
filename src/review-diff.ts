import { spawnSync } from 'node:child_process';
import { EMPTY_TREE_SHA } from './git.js';

type ReviewDiff = { ok: true; diff: string; partialPaths?: string[] } | { ok: false; error: string };

// One Git invocation keeps stats and patch in the same order, with identical exclusions.
// NUL separators preserve tabs, spaces and newlines in names, including both sides of renames.
function manifest(stats: string, patch: string, limit: number, paths: string[]): string | undefined {
  const fields = stats.split('\0');
  const rows: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i]);
    if (!match) return undefined;
    const [, added, removed, path] = match;
    let name = JSON.stringify(path);
    if (!path) {
      const from = fields[++i], to = fields[++i];
      if (!from || !to) return undefined;
      paths.push(to);
      name = JSON.stringify(from) + ' -> ' + JSON.stringify(to);
    } else paths.push(path);
    rows.push(`+${added} -${removed} ${name}`);
  }
  const starts = Array.from(patch.matchAll(/^diff --git /gm), m => m.index);
  return rows.map((row, i) => {
    // A file type change can generate multiple patch sections. Require inspection of
    // every path if the sections cannot be matched to the stat entries one to one.
    const state = starts.length !== rows.length ? 'inspect' : starts[i] >= limit ? 'omitted'
      : (starts[i + 1] ?? patch.length) > limit ? 'partial' : 'included';
    return `[${state}] ${row}`;
  }).join('\n');
}

export function prepareReviewDiff(
  root: string, baseSha: string | null | undefined, candidate: string, excludePaths: string[],
  limit: number, readOnlyEvidenceMode: boolean,
): ReviewDiff {
  const base = baseSha?.trim() || EMPTY_TREE_SHA;
  const excludes = excludePaths.map(p => p.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, ''))
    .filter(Boolean).map(p => ':(exclude)' + p);
  const result = spawnSync('git', ['-C', root, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
    '--numstat', '-z', '--patch', base, candidate, '--', '.', ...excludes], {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  const unavailable = { ok: false, error: 'Review diff unavailable' } as const;
  if (result.error || result.status !== 0) return unavailable;
  if (!result.stdout) return { ok: true, diff: '' };
  const split = result.stdout.indexOf('\0\0');
  if (split < 0) return unavailable;
  const patch = result.stdout.slice(split + 2);
  if (!patch) return unavailable;
  if (patch.length <= limit) return { ok: true, diff: patch };
  if (readOnlyEvidenceMode) {
    return { ok: false, error: `Review diff exceeds the ${limit.toLocaleString('en-US')} character evidence budget with repository tools disabled` };
  }
  const partialPaths: string[] = [];
  const files = manifest(result.stdout.slice(0, split), patch, limit, partialPaths);
  if (!files) return unavailable;
  return { ok: true, partialPaths, diff: [
    `Partial diff from ${base} to ${candidate}. Showing ${limit} of ${patch.length} characters.`,
    'Inspect partial and omitted changes read-only, prioritizing high-impact files. Check every path marked inspect.',
    'Use the exact candidate and base where available. If you cannot assess important changes, report the missing coverage as blocking.',
    'Complete changed-file manifest (+added -removed, binary counts unavailable):', files,
    'Diff excerpt:', patch.slice(0, limit), '[end of partial diff]',
  ].join('\n') };
}
