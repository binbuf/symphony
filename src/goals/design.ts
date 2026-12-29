import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Config } from '../config.js';
import { dirtyFiles, type ProtectedSnapshot } from '../git.js';
import { rel, type Paths } from '../paths.js';
import type { SymphonyStore, TaskRow } from '../store/index.js';
import { UsageError } from '../util.js';
import type { ParsedGoalsDoc } from './parser.js';

export interface DesignDocEntry {
  relPath: string;
  absPath: string;
  bytes: number;
  sha256: string;
  headings: string[];
}

export interface DesignManifest {
  entries: DesignDocEntry[];
  sha256: string;
}

const SKIP_DIRS = new Set(['.git', '.symphony', 'node_modules', 'dist', 'build', '.venv', 'target']);

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractHeadings(markdown: string): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of markdown.split(/\r\n|\n/)) {
    if (/^[ \t]*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = /^#{1,3}[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (m) out.push(m[1].trim());
    if (out.length >= 25) break;
  }
  return out;
}

function walkDesignFiles(absTarget: string, root: string, out: Map<string, string>, depth = 6): void {
  if (depth < 0 || !existsSync(absTarget)) return;
  let st;
  try { st = statSync(absTarget); } catch { return; }
  if (st.isFile()) {
    const r = rel(root, absTarget);
    if (r && !out.has(r)) out.set(r, absTarget);
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of readdirSync(absTarget).sort()) {
    if (SKIP_DIRS.has(name)) continue;
    walkDesignFiles(join(absTarget, name), root, out, depth - 1);
  }
}

/** Resolve all human-authored protected paths (GOALS.md, docs/design/**, extra designDocs). */
export function resolveProtectedPaths(paths: Paths, config: Config, goalsDoc?: ParsedGoalsDoc): string[] {
  const raw: string[] = [
    rel(paths.root, paths.goals),
    ...(config.execution.profile === 'trusted_local' ? [rel(paths.root, join(dirname(paths.goals), 'GOALS.contract.json'))] : []),
    rel(paths.root, paths.designDir),
    ...config.goals.designDocs,
    ...(goalsDoc?.frontMatter.designDocs ?? []),
  ];
  const out = new Set<string>();
  for (const p of raw) {
    if (!p?.trim()) continue;
    const abs = isAbsolute(p) ? p : resolve(paths.root, p);
    const r = abs.startsWith(paths.root) ? rel(paths.root, abs) : p.replace(/\\/g, '/');
    const clean = r.replace(/^\.?\//, '').replace(/\/+$/, '');
    if (clean) out.add(clean);
  }
  return [...out].sort();
}

export function parsePersistedSnapshot(raw: string | null | undefined): ProtectedSnapshot | undefined {
  if (!raw) return undefined;
  try { return JSON.parse(raw) as ProtectedSnapshot; } catch { return undefined; }
}

/**
 * Union of current protected paths and all paths/files persisted in a task's pre-task protected
 * snapshot. Ensures recovery (`--replan`, crash recovery, failure isolation) never overwrites or
 * unstages edits to a doc that was protected when the task started even if it was later removed
 * from `designDocs`.
 */
export function unionProtectedPaths(currentProtected: string[], preProtected?: ProtectedSnapshot): string[] {
  const merged = new Set<string>();
  const add = (p: string) => {
    const n = p.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '');
    if (n) merged.add(n);
  };
  for (const p of currentProtected) add(p);
  if (preProtected) {
    for (const p of preProtected.paths ?? []) add(p);
    for (const p of Object.keys(preProtected.entries ?? {})) add(p);
  }
  const sorted = [...merged].sort();
  return sorted.filter((p) => !sorted.some((other) => other !== p && p.startsWith(`${other}/`)));
}

/**
 * Return dirty (staged, unstaged, or untracked) repository paths that were protected in any prior
 * task's persisted `pre_protected_snapshot_json`. Keeping these paths protected until the operator
 * commits or reverts them prevents subsequent tasks (e.g. after `--replan` when a doc is removed
 * from `designDocs`) from sweeping the operator's working draft into HEAD or clobbering their
 * separately staged index entry.
 */
export function collectDirtyPreviouslyProtectedPaths(
  root: string,
  tasks: Pick<TaskRow, 'pre_protected_snapshot_json'>[],
): string[] {
  const historical = new Set<string>();
  const addHist = (p: string) => {
    const n = p.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '');
    if (n) historical.add(n);
  };
  for (const t of tasks) {
    const snap = parsePersistedSnapshot(t.pre_protected_snapshot_json);
    if (!snap) continue;
    for (const p of snap.paths ?? []) addHist(p);
    for (const p of Object.keys(snap.entries ?? {})) addHist(p);
  }
  if (!historical.size) return [];
  const histList = [...historical];
  const matchesHistorical = (file: string): boolean =>
    histList.some((p) => file === p || file.startsWith(`${p}/`));

  const sticky = new Set<string>();
  for (const line of dirtyFiles(root)) {
    const raw = line.slice(3).trim();
    const parts = raw.includes(' -> ') ? raw.split(' -> ') : [raw];
    for (const part of parts) {
      const f = part.trim().replace(/^"|"$/g, '').replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '');
      if (!f || f === '.symphony' || f.startsWith('.symphony/') || f === '.stop') continue;
      if (matchesHistorical(f)) sticky.add(f);
    }
  }
  return [...sticky].sort();
}

/**
 * Shared effective protected-path resolution used by BOTH the Goal-Driven execution loop AND
 * `symphony approve` (plus daemon recovery). Returns the union of currently configured protected
 * planning paths and any still-dirty paths that were protected during prior goal-mode tasks.
 */
export function resolveEffectiveProtectedPaths(
  paths: Paths,
  config: Config,
  store: Pick<SymphonyStore, 'listTasks'>,
  taskSet: string,
  goalsDoc?: ParsedGoalsDoc,
): string[] {
  const current = resolveProtectedPaths(paths, config, goalsDoc);
  const goalTasks = store.listTasks(taskSet, { modeScope: 'goals' });
  const stickyDirty = collectDirtyPreviouslyProtectedPaths(paths.root, goalTasks);
  return unionProtectedPaths([...current, ...stickyDirty]);
}

/** Discover `docs/design/**` and configured extra design docs and compute a deterministic SHA-256 manifest. */
export function buildDesignManifest(paths: Paths, config: Config, goalsDoc?: ParsedGoalsDoc): DesignManifest {
  const files = new Map<string, string>();
  walkDesignFiles(paths.designDir, paths.root, files);
  const extra = [...config.goals.designDocs, ...(goalsDoc?.frontMatter.designDocs ?? [])];
  for (const entry of extra) {
    const abs = isAbsolute(entry) ? entry : resolve(paths.root, entry);
    if (!existsSync(abs) && abs !== paths.designDir) throw new UsageError('Missing design reference: ' + entry, 4);
    walkDesignFiles(abs, paths.root, files);
  }
  const goalsRel = rel(paths.root, paths.goals);
  files.delete(goalsRel);

  const entries: DesignDocEntry[] = [];
  for (const relPath of [...files.keys()].sort()) {
    const absPath = files.get(relPath)!;
    const bytes = readFileSync(absPath);
    entries.push({
      relPath,
      absPath,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      headings: /\.md$/i.test(relPath) ? extractHeadings(bytes.toString('utf8')) : [],
    });
  }
  const aggregate = sha256(JSON.stringify(entries.map((e) => ({ p: e.relPath, h: e.sha256 }))));
  return { entries, sha256: aggregate };
}

/**
 * Render the design doc bundle under `inlineDesignBudgetChars`, prioritizing docs referenced by
 * open `must` goals. Larger sets retain the full manifest so read-only tool-enabled models can
 * inspect additional docs on demand.
 */
export function renderDesignContext(
  manifest: DesignManifest,
  opts: {
    budgetChars: number;
    priorityPaths?: string[];
    readOnlyEvidenceMode: boolean;
  },
): string {
  const lines: string[] = ['### Design Document Manifest'];
  if (!manifest.entries.length) {
    lines.push('_No design documents found under docs/design/._');
    return lines.join('\n');
  }
  for (const e of manifest.entries) {
    const heads = e.headings.length ? ` — sections: ${e.headings.slice(0, 6).join(' · ')}` : '';
    lines.push(`- \`${e.relPath}\` (${e.bytes} B, sha ${e.sha256.slice(0, 10)})${heads}`);
  }

  const priority = new Set((opts.priorityPaths ?? []).map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '')));
  const ordered = [...manifest.entries].sort((a, b) => {
    const ap = priority.has(a.relPath) ? 0 : 1;
    const bp = priority.has(b.relPath) ? 0 : 1;
    return ap - bp || a.relPath.localeCompare(b.relPath);
  });

  const budget = Math.max(512, opts.budgetChars);
  let used = 0;
  const inlined: string[] = [];
  const omitted: string[] = [];

  for (const e of ordered) {
    if (!/\.md$/i.test(e.relPath)) { omitted.push(e.relPath); continue; }
    let text = '';
    try { text = readFileSync(e.absPath, 'utf8').trim(); } catch { continue; }
    const section = `#### ${e.relPath}\n${text}`;
    if (used + section.length <= budget) {
      inlined.push(section);
      used += section.length;
    } else if (used === 0) {
      inlined.push(`${section.slice(0, Math.max(200, budget - 80))}\n[… truncated to inlineDesignBudgetChars …]`);
      used = budget;
    } else {
      omitted.push(e.relPath);
    }
  }

  if (inlined.length) {
    lines.push('', '### Inlined Design Docs', ...inlined);
  }
  if (omitted.length) {
    lines.push(
      '',
      opts.readOnlyEvidenceMode
        ? `Omitted due to inlineDesignBudgetChars (${budget}): ${omitted.join(', ')} (summaries listed in manifest above).`
        : `Additional design docs not inlined due to inlineDesignBudgetChars (${budget}): ${omitted.join(', ')}. Inspect them directly read-only if relevant.`,
    );
  }
  return lines.join('\n');
}

/** Build a concise human-readable summary of changes between prior and current GOALS.md snapshots. */
export function summarizeGoalChanges(
  prevGoals: Array<{ id: string; priority: string; title: string; content_hash: string; status: string }>,
  nextDoc: ParsedGoalsDoc,
): string {
  const prevById = new Map(prevGoals.map((g) => [g.id, g]));
  const nextById = new Map(nextDoc.goals.map((g) => [g.id, g]));
  const lines: string[] = [];
  for (const g of nextDoc.goals) {
    const old = prevById.get(g.id);
    if (!old) lines.push(`+ Added ${g.id} [${g.priority}]: ${g.title}`);
    else if (old.content_hash !== g.contentHash) lines.push(`~ Updated ${g.id} [${g.priority}]: ${g.title}`);
  }
  for (const old of prevGoals) {
    if (old.status !== 'superseded' && !nextById.has(old.id)) {
      lines.push(`- Removed ${old.id}: ${old.title} (marked superseded)`);
    }
  }
  return lines.join('\n') || 'GOALS.md metadata or prose changed.';
}
