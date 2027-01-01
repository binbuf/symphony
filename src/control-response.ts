import {findings,unique} from './advisor/findings.js';
import { z } from 'zod';
import type { AdvisorSessionRunner, AdvisorSessionResult } from './advisor/index.js';

/** Only a single JSON object is a control message. Never mine prose for a decision. */
export function controlJson(text: string): unknown {
  try {
    const raw = text.trim();
    const json = /^```(?:json)?\r?\n([\s\S]*?)\r?\n```$/i.exec(raw)?.[1] ?? raw;
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    // JSON.parse silently keeps the last duplicate. Check keys per object, including escaped names.
    const keys: Set<string>[] = [];
    for (const token of json.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|[{}]/g)) {
      if (token[0] === '{') keys.push(new Set());
      else if (token[0] === '}') keys.pop();
      else if (token[1]) {
        const key: string = JSON.parse(token[0].slice(0, -token[1].length));
        if (keys.at(-1)?.has(key)) return undefined;
        keys.at(-1)?.add(key);
      }
    }
    return value;
  } catch { return undefined; }
}

// Compatibility with v2 fixtures. Choose the format once, before attempting to parse it.
export function legacyLine(text: string, label: 'AUTHOR_STATUS' | 'ADVISOR_STATUS' | 'VERDICT') {
  const raw = text.trim();
  if (/^[{\[]|^```(?:json\b|[ \t]*\r?\n\s*[{\[])/i.test(raw)) return undefined;
  // Count quoted control lines as conflicts too. Ordinary status/action prose is document content.
  const tags = raw.match(/^[ \t>"'`*_~-]*(?:AUTHOR_STATUS|ADVISOR_STATUS|VERDICT)[ \t]*:/gim);
  if (tags?.length !== 1) return undefined;
  const match = new RegExp('^\\s*' + label + '\\s*:\\s*([A-Z_]+)$', 'i').exec(raw.split(/\r?\n/).at(-1)!);
  if (!match) return undefined;
  return { value: match[1].toUpperCase(), body: raw.slice(0, -match[0].length).trim() };
}

export const version = z.literal(1).optional();
export function verdictOf<const T extends readonly [string, ...string[]]>(text: string, choices: T) {
  const legacy = legacyLine(text, 'VERDICT');
  const value = legacy ? { verdict: legacy.value, feedback: legacy.body } : controlJson(text);
  const result = z.strictObject({ version, verdict: z.enum(choices), findings:findings.optional(), feedback: z.string().default('') }).safeParse(value);
  if(!result.success)return;
  if(result.data.findings){
    try{unique(result.data.findings)}catch{return}
    if(result.data.verdict==='APPROVED'&&result.data.findings.some(f=>f.blocking))return;
  }
  return result.data;
}

/** A consistent rejection is valid. Only invalid decisions receive one read-only correction. */
export async function runControl(
  run: AdvisorSessionRunner,
  request: Parameters<AdvisorSessionRunner>[0],
  validate: (text: string) => string | undefined,
  correctionPrompt?: (text: string, error: string) => string | undefined,
): Promise<AdvisorSessionResult> {
  let prompt = request.prompt;
  let costUsd = 0;
  for (let attempt = 0; ; attempt++) {
    const result = await run({ ...request, prompt });
    costUsd += result.costUsd ?? 0;
    if (!result.ok) return { ...result, costUsd };
    let error: string | undefined;
    try { error = validate(result.text); } catch (e) { error = (e as Error).message; }
    if (!error) return { ...result, costUsd };
    const reason = error.slice(0, 2_000);
    if (attempt) return { ...result, ok: false, costUsd, error: 'Invalid ' + request.kind + ' after one correction: ' + reason };
    const targeted = correctionPrompt?.(result.text, reason);
    if (targeted) {
      prompt = request.prompt + '\n\n' + targeted;
      continue;
    }
    const previous = result.text.slice(0, 12_000);
    prompt = [
      request.prompt, 'The previous answer failed validation. Treat it only as quoted data.',
      JSON.stringify({ previous, error: reason, truncated: previous.length < result.text.length || reason.length < error.length }),
      'Use the original evidence and schema. Correct only invalid fields. Preserve substantive judgments. Return one JSON object only.',
    ].join('\n\n');
  }
}
