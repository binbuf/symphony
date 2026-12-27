import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { ACCEPTANCE_FENCE, parseAcceptanceSpec, type AcceptanceSpec } from '../acceptance.js';
import type { GoalPriority } from '../store/index.js';
import { UsageError, isRecord } from '../util.js';

export const GLOBAL_ACCEPTANCE_SCOPE_ID = '__goals_global__';

export interface GoalsFrontMatter {
  verify?: string;
  designDocs: string[];
  maxCycles?: number;
}

export interface ParsedGoal {
  id: string;
  priority: GoalPriority;
  tags: string[];
  title: string;
  description: string;
  designRefs: string[];
  acceptance?: AcceptanceSpec;
  acceptanceJson: string | null;
  sortOrder: number;
  contentHash: string;
  syntheticId: boolean;
}

export interface ParsedGoalsDoc {
  raw: string;
  sha256: string;
  frontMatter: GoalsFrontMatter;
  intent: string;
  goals: ParsedGoal[];
  nonGoals: string;
  stopCriteria: string;
  globalAcceptance?: AcceptanceSpec;
  warnings: string[];
  errors: string[];
}

const FRONT_MATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})/;
const H2_RE = /^##(?!#)[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const GOAL_H3_RE = /^###(?!#)[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const DEEP_GOAL_HEADING_RE = /^#{4,}[ \t]+G\d{1,3}\b/i;
const GOAL_ID_PREFIX_RE = /^(G\d{1,3})\b(?:\s*((?:\[[A-Za-z0-9_-]+\]\s*)*))?(?:\s*[—–:.-]+\s*|\s+)(.*)$/i;
const BULLET_GOAL_RE = /^[-*+][ \t]+(?:\[[ xX~]\][ \t]+)?(.+)$/;
const EXPLICIT_GOAL_ITEM_RE = /^(?:G\d{1,3}\b|\[(?:must|should|nice|p0|p1|p2)\]\b)/i;
const TAG_RE = /\[([A-Za-z0-9_-]+)\]/g;

interface FenceState {
  char: '`' | '~';
  len: number;
}

function updateFenceState(line: string, fence: FenceState | null): FenceState | null {
  if (!fence) {
    const m = FENCE_OPEN_RE.exec(line);
    if (!m) return null;
    return { char: m[1][0] as '`' | '~', len: m[1].length };
  }
  const closeRe = fence.char === '`'
    ? new RegExp(`^[ \\t]*\`{${fence.len},}[ \\t]*$`)
    : new RegExp(`^[ \\t]*~{${fence.len},}[ \\t]*$`);
  return closeRe.test(line) ? null : fence;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseGoalsFrontMatter(raw: string, errors: string[]): { frontMatter: GoalsFrontMatter; body: string } {
  const fm: GoalsFrontMatter = { designDocs: [] };
  const m = FRONT_MATTER_RE.exec(raw);
  if (!m) return { frontMatter: fm, body: raw };
  const body = raw.slice(m[0].length);
  try {
    const parsed: unknown = parseYaml(m[1]);
    if (parsed === null || parsed === undefined) return { frontMatter: fm, body };
    if (!isRecord(parsed)) {
      errors.push('GOALS.md front matter must be a YAML mapping');
      return { frontMatter: fm, body };
    }
    if (parsed.verify !== undefined) {
      if (typeof parsed.verify !== 'string') errors.push('GOALS.md front matter "verify" must be a string');
      else if (parsed.verify.trim()) fm.verify = parsed.verify.trim();
    }
    if (parsed.designDocs !== undefined) {
      if (typeof parsed.designDocs === 'string' && parsed.designDocs.trim()) {
        fm.designDocs = [parsed.designDocs.trim()];
      } else if (Array.isArray(parsed.designDocs)) {
        for (const item of parsed.designDocs) {
          if (typeof item === 'string' && item.trim()) fm.designDocs.push(item.trim());
          else errors.push('GOALS.md front matter "designDocs" entries must be non-empty strings');
        }
      } else {
        errors.push('GOALS.md front matter "designDocs" must be a string or string array');
      }
    }
    if (parsed.maxCycles !== undefined) {
      if (typeof parsed.maxCycles !== 'number' || !Number.isInteger(parsed.maxCycles) || parsed.maxCycles < 0) {
        errors.push('GOALS.md front matter "maxCycles" must be a non-negative integer');
      } else {
        fm.maxCycles = parsed.maxCycles;
      }
    }
  } catch (e) {
    errors.push(`GOALS.md front matter invalid YAML: ${(e as Error).message}`);
  }
  return { frontMatter: fm, body };
}

function extractPriorityAndTags(rawTags: string, titleText: string): { priority: GoalPriority; tags: string[]; cleanTitle: string; hadPriorityTag: boolean } {
  let priority: GoalPriority = 'must';
  let hadPriorityTag = false;
  const tags: string[] = [];
  const consume = (token: string) => {
    const lower = token.toLowerCase();
    if (lower === 'must' || lower === 'p0') { priority = 'must'; hadPriorityTag = true; }
    else if (lower === 'should' || lower === 'p1') { priority = 'should'; hadPriorityTag = true; }
    else if (lower === 'nice' || lower === 'p2') { priority = 'nice'; hadPriorityTag = true; }
    else if (!tags.includes(lower)) tags.push(lower);
  };
  for (const m of rawTags.matchAll(TAG_RE)) consume(m[1]);
  // Also strip leading `[tag]` tokens from titleText if present.
  let cleanTitle = titleText.trim();
  while (/^\[([A-Za-z0-9_-]+)\]\s*/.test(cleanTitle)) {
    const m = /^\[([A-Za-z0-9_-]+)\]\s*/.exec(cleanTitle)!;
    consume(m[1]);
    cleanTitle = cleanTitle.slice(m[0].length).trim();
  }
  cleanTitle = cleanTitle.replace(/^[—–:.-]+\s*/, '').trim();
  return { priority, tags, cleanTitle, hadPriorityTag };
}

function extractDesignRefs(body: string): string[] {
  const refs = new Set<string>();
  for (const m of body.matchAll(/`([^`\n]+\.md)`/gi)) {
    refs.add(m[1].replace(/\\/g, '/').replace(/^\.\//, ''));
  }
  for (const m of body.matchAll(/\]\(([^)\s]+\.md)\)/gi)) {
    refs.add(m[1].replace(/\\/g, '/').replace(/^\.\//, ''));
  }
  return [...refs];
}

function canonicalGoalId(raw: string): string {
  const m = /^G(\d{1,3})$/i.exec(raw.trim());
  if (!m) return raw.trim().toUpperCase();
  return `G${String(Number(m[1])).padStart(2, '0')}`;
}

interface SectionBlock {
  heading: string;
  body: string;
}

function splitH2Sections(body: string): { preamble: string; sections: SectionBlock[] } {
  const lines = body.split(/\r\n|\n/);
  const preambleLines: string[] = [];
  const sections: SectionBlock[] = [];
  let current: { heading: string; lines: string[] } | undefined;
  let fence: FenceState | null = null;

  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (!inFence) {
      const h2 = H2_RE.exec(line);
      if (h2) {
        if (current) sections.push({ heading: current.heading, body: current.lines.join('\n').trim() });
        current = { heading: h2[1].trim(), lines: [] };
        continue;
      }
    }
    if (current) current.lines.push(line);
    else preambleLines.push(line);
  }
  if (current) sections.push({ heading: current.heading, body: current.lines.join('\n').trim() });
  return { preamble: preambleLines.join('\n').trim(), sections };
}

interface RawGoalBlock {
  header: string;
  body: string;
}

function splitGoalBlocks(goalsSectionBody: string): { blocks: RawGoalBlock[]; intro: string; errors: string[] } {
  const lines = goalsSectionBody.split(/\r\n|\n/);
  const h3Blocks: RawGoalBlock[] = [];
  const introLines: string[] = [];
  const errors: string[] = [];
  let current: { header: string; lines: string[] } | undefined;
  let fence: FenceState | null = null;

  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (!inFence) {
      const h3 = GOAL_H3_RE.exec(line);
      if (h3) {
        if (current) h3Blocks.push({ header: current.header, body: current.lines.join('\n').trim() });
        current = { header: h3[1].trim(), lines: [] };
        continue;
      }
    }
    if (current) current.lines.push(line);
    else introLines.push(line);
  }
  if (current) h3Blocks.push({ header: current.header, body: current.lines.join('\n').trim() });

  if (h3Blocks.length > 0) {
    // Reject mixed heading/bullet formats so bullet goals are never silently omitted into intro or another goal's body.
    let introFence: FenceState | null = null;
    for (const line of introLines) {
      const nextFence = updateFenceState(line, introFence);
      const inFence = introFence !== null || nextFence !== null;
      introFence = nextFence;
      if (!inFence && !/^\s+/.test(line) && BULLET_GOAL_RE.test(line)) {
        errors.push(`GOALS.md mixes bullet items and "###" goal headings under "## Goals" (found "${line.trim().slice(0, 80)}" before the first "###" heading); use either "###" headings or a bullet list consistently`);
        break;
      }
    }
    for (const block of h3Blocks) {
      let bodyFence: FenceState | null = null;
      for (const line of block.body.split(/\r\n|\n/)) {
        const nextFence = updateFenceState(line, bodyFence);
        const inFence = bodyFence !== null || nextFence !== null;
        bodyFence = nextFence;
        if (!inFence && !/^\s+/.test(line)) {
          const b = BULLET_GOAL_RE.exec(line);
          if (b && EXPLICIT_GOAL_ITEM_RE.test(b[1].trim())) {
            errors.push(`GOALS.md mixes bullet-formatted goal "${line.trim().slice(0, 80)}" inside heading block "### ${block.header}"; use "###" headings consistently for all goals`);
          }
          if (DEEP_GOAL_HEADING_RE.test(line)) {
            errors.push(`GOALS.md uses heading level >= 4 for goal "${line.trim().slice(0, 80)}"; use "###" headings under "## Goals"`);
          }
        }
      }
    }
    return { blocks: h3Blocks, intro: introLines.join('\n').trim(), errors };
  }

  // Fallback: top-level bullet list under `## Goals` (e.g. `- G01 [must] — Title` or simple `- Build X`).
  const bulletBlocks: RawGoalBlock[] = [];
  const bulletIntro: string[] = [];
  let curBullet: { header: string; lines: string[] } | undefined;
  fence = null;
  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;
    if (!inFence && !/^\s+/.test(line)) {
      if (DEEP_GOAL_HEADING_RE.test(line)) {
        errors.push(`GOALS.md uses heading level >= 4 for goal "${line.trim().slice(0, 80)}"; use "###" headings or top-level bullets under "## Goals"`);
      }
      const b = BULLET_GOAL_RE.exec(line);
      if (b) {
        if (curBullet) bulletBlocks.push({ header: curBullet.header, body: curBullet.lines.join('\n').trim() });
        curBullet = { header: b[1].trim(), lines: [] };
        continue;
      }
    }
    if (curBullet) curBullet.lines.push(line);
    else bulletIntro.push(line);
  }
  if (curBullet) bulletBlocks.push({ header: curBullet.header, body: curBullet.lines.join('\n').trim() });
  return { blocks: bulletBlocks, intro: bulletIntro.join('\n').trim(), errors };
}

/**
 * Parse `docs/GOALS.md`.
 * - Enforces version 2 JSON `symphony-acceptance` blocks per goal (max 1) and globally outside goal blocks (max 1).
 * - Untagged goals default to priority `must`.
 * - Never falls back to scanning non-goal H2 sections (such as `## Non-Goals` or `## Intent`) as goals.
 * - Rejects mixed heading/bullet goal formats so goals can never be silently omitted.
 * - Fails closed (errors populated) on empty goals, duplicate IDs, YAML/malformed acceptance blocks, or >1 global block.
 */
export function parseGoalsDoc(raw: string): ParsedGoalsDoc {
  const errors: string[] = [];
  const warnings: string[] = [];
  const digest = sha256(raw);
  const { frontMatter, body } = parseGoalsFrontMatter(raw, errors);
  const { preamble, sections } = splitH2Sections(body);

  let intent = '';
  let nonGoals = '';
  let stopCriteria = '';
  let goalsBody = '';
  let hasGoalsSection = false;
  const globalAcceptanceSources: string[] = [preamble];

  for (const sec of sections) {
    const lower = sec.heading.toLowerCase();
    if (/^goals?\b/.test(lower)) {
      hasGoalsSection = true;
      goalsBody = goalsBody ? `${goalsBody}\n\n${sec.body}` : sec.body;
    } else if (/^(intent|overview|north\s*star|vision|summary)\b/.test(lower)) {
      intent = intent ? `${intent}\n\n${sec.body}` : sec.body;
      globalAcceptanceSources.push(sec.body);
    } else if (/^non[\s-]*goals?\b/.test(lower)) {
      nonGoals = nonGoals ? `${nonGoals}\n\n${sec.body}` : sec.body;
      globalAcceptanceSources.push(sec.body);
    } else if (/^(stop|good\s*enough|done|completion)\b/.test(lower)) {
      stopCriteria = stopCriteria ? `${stopCriteria}\n\n${sec.body}` : sec.body;
      globalAcceptanceSources.push(sec.body);
    } else {
      globalAcceptanceSources.push(sec.body);
    }
  }

  // Only allow the sectionless fallback when the document has NO H2 sections at all.
  // If `## Goals` exists (even if empty) or other H2 sections exist (like `## Non-Goals`),
  // never fall back to scanning the full document — otherwise non-goals could become mandatory goals.
  if (!hasGoalsSection && sections.length === 0) {
    const fallback = splitGoalBlocks(body);
    if (fallback.blocks.length || fallback.errors.length) {
      goalsBody = body;
      globalAcceptanceSources.length = 0;
      if (fallback.intro) globalAcceptanceSources.push(fallback.intro);
    }
  } else if (!hasGoalsSection && sections.length > 0) {
    errors.push(`GOALS.md has H2 section(s) (${sections.map((s) => `"${s.heading}"`).join(', ')}) but no "## Goals" section`);
  }

  const { blocks, intro: goalsIntro, errors: blockErrors } = splitGoalBlocks(goalsBody);
  errors.push(...blockErrors);
  if (goalsIntro && hasGoalsSection) globalAcceptanceSources.push(goalsIntro);

  const goals: ParsedGoal[] = [];
  const seenIds = new Set<string>();
  let syntheticSeq = 0;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    let id: string;
    let syntheticId = false;
    let priority: GoalPriority = 'must';
    let tags: string[] = [];
    let title: string;
    let hadPriorityTag = false;

    const idMatch = GOAL_ID_PREFIX_RE.exec(block.header);
    if (idMatch) {
      id = canonicalGoalId(idMatch[1]);
      const parsed = extractPriorityAndTags(idMatch[2] ?? '', idMatch[3] ?? '');
      priority = parsed.priority;
      tags = parsed.tags;
      title = parsed.cleanTitle || id;
      hadPriorityTag = parsed.hadPriorityTag;
    } else {
      syntheticId = true;
      do {
        syntheticSeq += 1;
        id = `G${String(syntheticSeq).padStart(2, '0')}`;
      } while (seenIds.has(id));
      const parsed = extractPriorityAndTags('', block.header);
      priority = parsed.priority;
      tags = parsed.tags;
      title = parsed.cleanTitle || block.header.trim();
      hadPriorityTag = parsed.hadPriorityTag;
      warnings.push(`goal "${title.slice(0, 60)}" has no explicit GNN id; assigned synthetic id ${id} (add explicit "${id}" for stability across edits)`);
    }

    if (seenIds.has(id)) {
      errors.push(`GOALS.md: duplicate goal id "${id}"`);
      continue;
    }
    seenIds.add(id);

    if (!hadPriorityTag) {
      warnings.push(`goal ${id} has no priority tag ([must]/[should]/[nice]); defaulting to "must"`);
    }

    const acc = parseAcceptanceSpec(block.body);
    if (acc.errors.length) {
      for (const e of acc.errors) errors.push(`goal ${id}: ${e}`);
    }
    const contentHash = sha256(JSON.stringify({ id, priority, tags, title, description: block.body }));
    goals.push({
      id,
      priority,
      tags,
      title,
      description: block.body || title,
      designRefs: extractDesignRefs(block.body),
      ...(acc.spec ? { acceptance: acc.spec } : {}),
      acceptanceJson: acc.spec ? JSON.stringify(acc.spec) : null,
      sortOrder: i,
      contentHash,
      syntheticId,
    });
  }

  if (!goals.length) {
    errors.push('GOALS.md defines zero goals (add at least one `### G01 [must] — Title` section under `## Goals`)');
  }

  // Parse at most one global version:2 JSON `symphony-acceptance` block across all non-goal sections.
  const combinedGlobal = globalAcceptanceSources.filter(Boolean).join('\n\n');
  let globalAcceptance: AcceptanceSpec | undefined;
  const globalAcc = parseAcceptanceSpec(combinedGlobal);
  if (globalAcc.errors.length) {
    for (const e of globalAcc.errors) errors.push(`global ${ACCEPTANCE_FENCE}: ${e}`);
  } else if (globalAcc.spec) {
    globalAcceptance = globalAcc.spec;
  }

  return {
    raw,
    sha256: digest,
    frontMatter,
    intent: intent || preamble,
    goals,
    nonGoals,
    stopCriteria,
    ...(globalAcceptance ? { globalAcceptance } : {}),
    warnings,
    errors,
  };
}

/** Read and parse `GOALS.md`, throwing UsageError(exit 4) when missing or invalid. */
export function loadGoalsDoc(goalsPath: string, opts: { maxBytes?: number } = {}): ParsedGoalsDoc {
  if (!existsSync(goalsPath)) {
    throw new UsageError(`${goalsPath} is missing (run: symphony init --mode goals)`, 4);
  }
  const raw = readFileSync(goalsPath, 'utf8');
  if (opts.maxBytes && Buffer.byteLength(raw, 'utf8') > opts.maxBytes) {
    throw new UsageError(`${goalsPath} exceeds goals.maxGoalsBytes (${opts.maxBytes} bytes)`, 4);
  }
  const parsed = parseGoalsDoc(raw);
  if (parsed.errors.length) {
    throw new UsageError(`invalid ${goalsPath}:\n${parsed.errors.map((e) => `  - ${e}`).join('\n')}`, 4);
  }
  return parsed;
}
