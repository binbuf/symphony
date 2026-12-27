import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { Config } from '../config.js';
import { rel, type Paths } from '../paths.js';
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

function walkMarkdown(absTarget: string, root: string, out: Map<string, string>, depth = 6): void {
  if (depth < 0 || !existsSync(absTarget)) return;
  let st;
  try { st = statSync(absTarget); } catch { return; }
  if (st.isFile()) {
    if (/\.md$/i.test(absTarget)) {
      const r = rel(root, absTarget);
      if (r && !out.has(r)) out.set(r, absTarget);
    }
    return;
  }
  if (!st.isDirectory()) return;
  for (const name of readdirSync(absTarget).sort()) {
    if (SKIP_DIRS.has(name)) continue;
    walkMarkdown(join(absTarget, name), root, out, depth - 1);
  }
}

/** Resolve all human-authored protected paths (GOALS.md, docs/design/**, extra designDocs). */
export function resolveProtectedPaths(paths: Paths, config: Config, goalsDoc?: ParsedGoalsDoc): string[] {
  const raw: string[] = [
    rel(paths.root, paths.goals),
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

/** Discover `docs/design/**` and configured extra design docs and compute a deterministic SHA-256 manifest. */
export function buildDesignManifest(paths: Paths, config: Config, goalsDoc?: ParsedGoalsDoc): DesignManifest {
  const files = new Map<string, string>();
  walkMarkdown(paths.designDir, paths.root, files);
  const extra = [...config.goals.designDocs, ...(goalsDoc?.frontMatter.designDocs ?? [])];
  for (const entry of extra) {
    const abs = isAbsolute(entry) ? entry : resolve(paths.root, entry);
    walkMarkdown(abs, paths.root, files);
  }
  const goalsRel = rel(paths.root, paths.goals);
  files.delete(goalsRel);

  const entries: DesignDocEntry[] = [];
  for (const relPath of [...files.keys()].sort()) {
    const absPath = files.get(relPath)!;
    let content = '';
    try { content = readFileSync(absPath, 'utf8'); } catch { continue; }
    entries.push({
      relPath,
      absPath,
      bytes: Buffer.byteLength(content, 'utf8'),
      sha256: sha256(content),
      headings: extractHeadings(content),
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
