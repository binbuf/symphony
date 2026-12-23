import { spawnSync } from 'node:child_process';
import { MODEL_ROLES, composeModel, resolveRole, type Config, type ModelRoleName } from './config.js';
import { parseModelVariants } from './providers/opencode.js';
import type { ProviderName } from './providers/types.js';
import { resolveSpawn } from './spawn.js';
import { UsageError, isRecord, str } from './util.js';

export interface CatalogModel {
  id: string;
  variants?: string[];
}

export interface ProviderCatalog {
  provider: ProviderName;
  available: boolean;
  models: CatalogModel[];
  /** Human-readable reason when the catalog could not be queried. */
  reason?: string;
}

export interface RoleValidation {
  role: ModelRoleName;
  provider: ProviderName;
  model: string;
  variant?: string;
  ok: boolean;
  checked: boolean;
  catalogAvailable: boolean;
  error?: string;
  suggestions: string[];
}

function probe(bin: string, args: string[], cwd?: string, timeoutMs = 30_000): { ok: boolean; stdout: string; stderr: string; enoent: boolean } {
  const launch = resolveSpawn(bin, args, { cwd });
  const r = spawnSync(launch.command, launch.args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: process.env,
    cwd,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  const enoent = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  return {
    ok: r.status === 0,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    enoent,
  };
}

function parseModelListOutput(out: string): CatalogModel[] {
  const text = out.trim();
  if (!text) return [];
  // JSON shapes: array of strings/objects, or { data: [...] }, or { models: [...] }.
  try {
    const root: unknown = JSON.parse(text);
    const list: unknown[] = Array.isArray(root)
      ? root
      : isRecord(root) && Array.isArray(root.data)
        ? root.data
        : isRecord(root) && Array.isArray(root.models)
          ? root.models
          : [];
    const models: CatalogModel[] = [];
    for (const entry of list) {
      if (typeof entry === 'string') {
        models.push({ id: entry.trim() });
        continue;
      }
      if (!isRecord(entry)) continue;
      const id = str(entry.id) ?? str(entry.slug) ?? str(entry.name) ?? str(entry.model);
      if (!id) continue;
      const variants: string[] = [];
      if (Array.isArray(entry.variants)) {
        for (const v of entry.variants) {
          const vid = typeof v === 'string' ? v : isRecord(v) ? str(v.id) : undefined;
          if (vid) variants.push(vid);
        }
      }
      if (Array.isArray(entry.supported_reasoning_efforts)) {
        for (const v of entry.supported_reasoning_efforts) {
          const vid = typeof v === 'string' ? v : isRecord(v) ? str(v.effort) ?? str(v.id) : undefined;
          if (vid) variants.push(vid);
        }
      }
      models.push({ id: id.trim(), ...(variants.length ? { variants } : {}) });
    }
    if (models.length) return models;
  } catch { /* plain text */ }
  const models: CatalogModel[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cleaned = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!cleaned) continue;
    // Plain text catalogs list a slug first, sometimes followed by a description or bullet.
    const slug = cleaned.match(/[A-Za-z0-9][A-Za-z0-9._/-]*(?:#[\w.-]+)?/)?.[0];
    if (!slug) continue;
    if (/^(available|models?|usage|help|error|warning|no)\b/i.test(cleaned)) continue;
    if (!models.some((m) => m.id === slug)) models.push({ id: slug });
  }
  return models;
}

const catalogCache = new Map<string, ProviderCatalog>();

/** Query a provider's live model catalog where the CLI exposes one. */
export function getProviderCatalog(provider: ProviderName, bin: string, opts: { cwd?: string; refresh?: boolean } = {}): ProviderCatalog {
  if (provider === 'fake') {
    return { provider, available: false, models: [], reason: 'fake provider has no live catalog' };
  }
  const key = `${provider}\0${bin}`;
  if (!opts.refresh && catalogCache.has(key)) return catalogCache.get(key)!;

  let result: ProviderCatalog;
  if (provider === 'opencode') {
    const r = probe(bin, ['api', 'GET', '/api/model'], opts.cwd);
    if (!r.ok) {
      result = { provider, available: false, models: [], reason: r.enoent ? `${bin} not found` : `catalog command failed (exit ${r.ok ? 0 : 1}): ${(r.stderr || r.stdout).trim().slice(0, 200)}` };
    } else {
      const map = parseModelVariants(r.stdout);
      const models: CatalogModel[] = [...map.entries()].map(([id, variants]) => ({
        id,
        ...(variants.size ? { variants: [...variants] } : {}),
      }));
      result = models.length
        ? { provider, available: true, models }
        : { provider, available: false, models: [], reason: 'OpenCode catalog returned no models' };
    }
  } else if (provider === 'antigravity') {
    const r = probe(bin, ['models'], opts.cwd);
    if (!r.ok) {
      result = { provider, available: false, models: [], reason: r.enoent ? `${bin} not found` : `agy models failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}` };
    } else {
      const models = parseModelListOutput(r.stdout);
      result = models.length
        ? { provider, available: true, models }
        : { provider, available: false, models: [], reason: 'agy models returned no models' };
    }
  } else if (provider === 'codex') {
    // Codex has shipped a few different catalog surfaces; probe the known shapes and accept the first
    // one that returns models. Never infer availability from --version alone.
    const attempts: string[][] = [
      ['models', 'list', '--json'],
      ['models', 'list'],
      ['models'],
      ['model', 'list'],
    ];
    let lastReason = '';
    let found: CatalogModel[] = [];
    for (const args of attempts) {
      const r = probe(bin, args, opts.cwd);
      if (r.enoent) { lastReason = `${bin} not found`; break; }
      if (!r.ok) { lastReason = (r.stderr || r.stdout).trim().slice(0, 200); continue; }
      const models = parseModelListOutput(r.stdout);
      if (models.length) { found = models; break; }
    }
    result = found.length
      ? { provider, available: true, models: found }
      : { provider, available: false, models: [], reason: lastReason || 'Codex catalog is not exposed by this CLI' };
  } else {
    result = { provider, available: false, models: [], reason: `${provider} does not expose a model catalog` };
  }
  catalogCache.set(key, result);
  return result;
}

/** Clear the process-wide catalog cache (tests / doctor refresh). */
export function clearCatalogCache(): void {
  catalogCache.clear();
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[m][n];
}

/** Closest catalog entries, preferring entries sharing a family prefix (e.g. "astra"). */
export function closestModels(model: string, available: string[], max = 5): string[] {
  const lower = model.toLowerCase();
  const family = lower.split(/[\/]/).pop() ?? lower;
  const token = family.split(/[.-]/)[0] ?? family;
  const scored = available.map((id) => {
    const lid = id.toLowerCase();
    let score = editDistance(lower, lid);
    if (lid.includes(token)) score -= 4;
    if (lid.includes('astra') && lower.includes('astra')) score -= 4;
    return { id, score };
  });
  scored.sort((a, b) => a.score - b.score || a.id.localeCompare(b.id));
  return scored.slice(0, max).map((x) => x.id);
}

export interface ValidateCatalogOptions {
  /** Validate only these roles; defaults to every role that resolves to a non-utility model. */
  roles?: ModelRoleName[];
  cwd?: string;
  refresh?: boolean;
  /** When false, unavailable catalogs are returned as checked:false rather than failures. */
  strict?: boolean;
}

/**
 * Validate configured model roles against the provider's live catalog. Never substitutes another
 * model: an unconfirmed slug is an explicit preflight failure naming the closest available entries.
 */
export function validateModelCatalog(config: Config, opts: ValidateCatalogOptions = {}): RoleValidation[] {
  const roles = opts.roles ?? [...MODEL_ROLES];
  const results: RoleValidation[] = [];
  for (const role of roles) {
    const spec = resolveRole(config, role);
    const provider = spec.provider;
    const model = composeModel(provider, spec.modelProvider, spec.model) ?? spec.model;
    const bin = config.providers[provider]?.bin ?? provider;
    const catalog = getProviderCatalog(provider, bin, { cwd: opts.cwd, refresh: opts.refresh });
    if (!catalog.available) {
      results.push({
        role,
        provider,
        model,
        variant: spec.variant,
        ok: true,
        checked: false,
        catalogAvailable: false,
        error: catalog.reason,
        suggestions: [],
      });
      continue;
    }
    const availableIds = catalog.models.map((m) => m.id);
    const exact = catalog.models.find((m) => m.id === model || m.id === spec.model);
    if (!exact) {
      const suggestions = closestModels(model, availableIds);
      const family = model.toLowerCase().includes('astra')
        ? availableIds.filter((id) => id.toLowerCase().includes('astra'))
        : suggestions;
      const shown = family.length ? family : suggestions;
      const error = `model \`${model}\` not found in ${provider} catalog${shown.length ? `; available${model.toLowerCase().includes('astra') ? ' Astra' : ''} models: ${shown.map((s) => `\`${s}\``).join(', ')}` : ''}. Update symphony.config.yaml (models.${role}).`;
      results.push({
        role,
        provider,
        model,
        variant: spec.variant,
        ok: false,
        checked: true,
        catalogAvailable: true,
        error,
        suggestions: shown,
      });
      continue;
    }
    if (spec.variant && exact.variants?.length && !exact.variants.includes(spec.variant)) {
      const suggestions = exact.variants;
      const error = `variant \`${spec.variant}\` is not available for model \`${model}\` in the ${provider} catalog; available variants: ${suggestions.map((s) => `\`${s}\``).join(', ')}. Update symphony.config.yaml (models.${role}.variant).`;
      results.push({
        role,
        provider,
        model,
        variant: spec.variant,
        ok: false,
        checked: true,
        catalogAvailable: true,
        error,
        suggestions,
      });
      continue;
    }
    results.push({
      role,
      provider,
      model,
      variant: spec.variant,
      ok: true,
      checked: true,
      catalogAvailable: true,
      suggestions: [],
    });
  }
  return results;
}

/** Fail closed (exit 4) when any active role's model is not present in its provider catalog. */
export function assertValidModelCatalog(config: Config, opts: ValidateCatalogOptions = {}): RoleValidation[] {
  const results = validateModelCatalog(config, opts);
  const failures = results.filter((r) => !r.ok);
  if (failures.length) {
    throw new UsageError(
      `model catalog validation failed:\n${failures.map((f) => `  models.${f.role}: ${f.error}`).join('\n')}`,
      4,
    );
  }
  return results;
}
