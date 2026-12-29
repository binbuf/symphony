import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configToYaml, DEFAULTS, loadConfig, MODEL_ROLES, PROVIDER_NAMES, type Config } from './config.js';
import type { ProviderName } from './providers/types.js';
import type { Logger } from './logger.js';
import { rel, type Paths } from './paths.js';
import { openStore } from './store/index.js';
import { atomicWriteSync, isRecord, nowIso } from './util.js';

const REMOVED_STANZAS = [
  'jev', 'judge', 'fallback', 'breakdown', 'vision', 'supervisor', 'mcp', 'escalation',
  'modelTiers', 'modelTierPolicy', 'tierRouting', 'decomposition', 'metric', 'scheduling', 'daemon',
];

export interface MigrateOptions {
  log: Logger;
  seed?: boolean;
}

function convertV1Config(raw: Record<string, unknown>): { config: Config; removed: string[]; notes: string[] } {
  const removed = REMOVED_STANZAS.filter((k) => raw[k] !== undefined);
  if (raw.provider !== undefined) removed.push('provider');
  if (raw.progress !== undefined) removed.push('progress');
  const notes: string[] = [];
  const base = structuredClone(DEFAULTS) as Config;

  // Providers: keep transport (bin/extraArgs) only; models move to semantic roles.
  if (isRecord(raw.providers)) {
    for (const p of PROVIDER_NAMES) {
      const val = raw.providers[p];
      if (!isRecord(val)) continue;
      if (typeof val.bin === 'string' && val.bin) base.providers[p].bin = val.bin;
      if (Array.isArray(val.extraArgs)) base.providers[p].extraArgs = val.extraArgs.filter((x): x is string => typeof x === 'string');
    }
  }
  // Workhorse model from old provider/providers.<provider>.
  const oldProvider = typeof raw.provider === 'string' && (PROVIDER_NAMES as string[]).includes(raw.provider)
    ? raw.provider as ProviderName
    : 'opencode';
  const pConf = isRecord(raw.providers) && isRecord(raw.providers[oldProvider]) ? raw.providers[oldProvider] as Record<string, unknown> : {};
  const model = typeof pConf.model === 'string' && pConf.model ? pConf.model : undefined;
  const variant = typeof pConf.variant === 'string' && pConf.variant ? pConf.variant : undefined;
  const modelProvider = typeof pConf.modelProvider === 'string' && pConf.modelProvider ? pConf.modelProvider : undefined;
  if (model) {
    base.models.workhorse = {
      provider: oldProvider,
      ...(modelProvider ? { modelProvider } : {}),
      model,
      ...(variant ? { variant } : {}),
    };
    notes.push(`mapped v1 provider ${oldProvider}/${model}${variant ? `#${variant}` : ''} to models.workhorse`);
  }
  base.models.utility = { role: 'workhorse' };

  if (isRecord(raw.execution)) {
    base.execution = { ...base.execution, ...(raw.execution as Partial<Config['execution']>) };
  }
  if (typeof raw.autoApprove === 'boolean') base.execution.autoApprove = raw.autoApprove;
  if (raw.onBlocked === 'stop' || raw.onBlocked === 'continue') base.execution.onBlocked = raw.onBlocked;
  if (typeof raw.nudge === 'boolean') base.execution.nudgeOnMissingResult = raw.nudge;

  if (typeof raw.timeoutMin === 'number') base.timeoutCheck.hardTimeoutMin = raw.timeoutMin;
  if (typeof raw.idleTimeoutMin === 'number') base.timeoutCheck.idleFallbackMin = raw.idleTimeoutMin;
  if (typeof raw.nudgeTimeoutMin === 'number') base.limits.nudgeTimeoutMin = raw.nudgeTimeoutMin;
  if (typeof raw.prepareTimeoutMin === 'number') base.limits.prepareTimeoutMin = raw.prepareTimeoutMin;
  if (typeof raw.maxTasksPerRun === 'number') base.limits.maxTasksPerRun = raw.maxTasksPerRun;
  if (typeof raw.maxCostUsdPerRun === 'number') base.limits.maxCostUsdPerRun = raw.maxCostUsdPerRun;
  if (typeof raw.maxContinuations === 'number' || (typeof raw.maxIterationsPerTask === 'number' && raw.maxIterationsPerTask>0)) {
    delete base.ralph.postReviewReserve;
    base.ralph.maxSubtasksPerTask=10;
  }
  if (typeof raw.maxContinuations === 'number') base.ralph.maxSessionsPerTask = Math.max(1, raw.maxContinuations + 1);
  if (typeof raw.maxIterationsPerTask === 'number' && raw.maxIterationsPerTask > 0) base.ralph.maxSessionsPerTask = raw.maxIterationsPerTask;

  if (typeof raw.maxProgressBytes === 'number' && raw.maxProgressBytes > 0) base.context.memoryBudgetChars = raw.maxProgressBytes;
  if (typeof raw.maxTaskBytes === 'number') base.context.maxTaskBytes = raw.maxTaskBytes;
  if (typeof raw.designDocs === 'boolean') base.context.designDocs = raw.designDocs;
  if (typeof raw.repoMap === 'boolean') base.context.repoMap = raw.repoMap;

  if (typeof raw.verifyCommand === 'string') base.verify.command = raw.verifyCommand;
  if (typeof raw.verifyTimeoutMin === 'number') base.verify.timeoutMin = raw.verifyTimeoutMin;
  if (typeof raw.inferVerify === 'boolean') base.verify.infer = raw.inferVerify;
  if (typeof raw.verifyRetries === 'number') base.verify.retries = raw.verifyRetries;
  if (typeof raw.verifyRepair === 'boolean') base.verify.repair = raw.verifyRepair;
  if (typeof raw.verifyRepairAttempts === 'number') base.verify.repairAttempts = raw.verifyRepairAttempts;
  if (typeof raw.verifyRepairTimeoutMin === 'number') base.verify.repairTimeoutMin = raw.verifyRepairTimeoutMin;

  if (isRecord(raw.git)) {
    const g = raw.git as Record<string, unknown>;
    if (typeof g.commitPerSession === 'boolean') base.git.commitPerSession = g.commitPerSession;
    if (g.checkpointMode === 'commit' || g.checkpointMode === 'ref') base.git.checkpointMode = g.checkpointMode;
    if (typeof g.autoIgnoreUntracked === 'boolean') base.git.autoIgnoreUntracked = g.autoIgnoreUntracked;
    if (Array.isArray(g.extraIgnore)) base.git.extraIgnore = g.extraIgnore.filter((x): x is string => typeof x === 'string');
    if (typeof g.commitMessageTemplate === 'string') base.git.commitMessageTemplate = g.commitMessageTemplate;
  }
  if (typeof raw.commitPerSession === 'boolean') base.git.commitPerSession = raw.commitPerSession;
  if (typeof raw.commitMessageTemplate === 'string') base.git.commitMessageTemplate = raw.commitMessageTemplate;

  if (isRecord(raw.retry)) {
    const r = raw.retry as Record<string, unknown>;
    if (typeof r.maxAttempts === 'number') base.retry.maxAttempts = r.maxAttempts;
    if (typeof r.baseSec === 'number') base.retry.baseSec = r.baseSec;
    if (typeof r.factor === 'number') base.retry.factor = r.factor;
    if (typeof r.maxSec === 'number') base.retry.maxSec = r.maxSec;
    if (typeof r.jitter === 'number') base.retry.jitter = r.jitter;
    if (typeof r.honorRetryAfter === 'boolean') base.retry.honorRetryAfter = r.honorRetryAfter;
  }
  if (isRecord(raw.halt)) {
    const h = raw.halt as Record<string, unknown>;
    if (typeof h.maxConsecutiveFailures === 'number') base.halt.maxConsecutiveFailures = h.maxConsecutiveFailures;
    if (typeof h.maxAttemptsPerTask === 'number') base.halt.maxAttemptsPerTask = h.maxAttemptsPerTask;
    if (Array.isArray(h.onCategories)) base.halt.onCategories = h.onCategories.filter((x): x is string => typeof x === 'string');
  }
  if (typeof raw.tui === 'boolean') base.ui.tui = raw.tui;
  if (typeof raw.timeZone === 'string' || typeof raw.timeZone === 'number') base.ui.timeZone = raw.timeZone as never;
  if (isRecord(raw.flex)) {
    const f = raw.flex as Record<string, unknown>;
    if (typeof f.variantPrefix === 'string') base.flex.variantPrefix = f.variantPrefix;
    if (Array.isArray(f.variants)) base.flex.variants = f.variants.filter((x): x is string => typeof x === 'string');
    if (f.onUnavailable === 'wait' || f.onUnavailable === 'block' || f.onUnavailable === 'standard') base.flex.onUnavailable = f.onUnavailable;
    else if (f.onUnavailable === 'fallback') {
      base.flex.onUnavailable = 'wait';
      notes.push('flex.onUnavailable "fallback" is removed in v2; mapped to safe default "wait"');
    }
    if (typeof f.pollIntervalSec === 'number') base.flex.pollIntervalSec = f.pollIntervalSec;
    if (typeof f.maxWaitMin === 'number') base.flex.maxWaitMin = f.maxWaitMin;
    if (f.onMaxWaitExceeded === 'block' || f.onMaxWaitExceeded === 'fail' || f.onMaxWaitExceeded === 'standard') base.flex.onMaxWaitExceeded = f.onMaxWaitExceeded;
  }
  if (isRecord(raw.watch)) {
    const w = raw.watch as Record<string, unknown>;
    if (typeof w.enabled === 'boolean') base.watch.enabled = w.enabled;
    if (typeof w.intervalMin === 'number') base.watch.intervalMin = w.intervalMin;
    if (typeof w.timeoutMin === 'number') base.watch.timeoutMin = w.timeoutMin;
  }
  if (isRecord(raw.slack)) {
    const s = raw.slack as Record<string, unknown>;
    if (typeof s.enabled === 'boolean') base.slack.enabled = s.enabled;
    if (typeof s.apiKeyEnv === 'string') base.slack.apiKeyEnv = s.apiKeyEnv;
    if (typeof s.project === 'string') base.slack.project = s.project;
    if (typeof s.channel === 'string') base.slack.channel = s.channel;
    if (typeof s.user === 'string') base.slack.user = s.user;
    if (typeof s.mention === 'boolean') base.slack.mention = s.mention;
    if (typeof s.timeoutMs === 'number') base.slack.timeoutMs = s.timeoutMs;
    if (isRecord(s.events)) {
      for (const [k, v] of Object.entries(s.events)) {
        if (typeof v === 'boolean' && k in base.slack.events) (base.slack.events as unknown as Record<string, boolean>)[k] = v;
      }
      for (const old of ['taskSplit', 'taskReplan', 'taskEscalated', 'taskJudge', 'taskContinue']) {
        if (s.events[old] !== undefined) notes.push(`slack.events.${old} removed in v2`);
      }
    }
  }
  if (isRecord(raw.hooks)) {
    for (const k of ['afterTask', 'onHalt', 'onBlocked', 'onRunEnd'] as const) {
      if (typeof raw.hooks[k] === 'string') base.hooks[k] = raw.hooks[k] as string;
    }
  }
  if (isRecord(raw.paths)) {
    for (const [k, v] of Object.entries(raw.paths)) {
      if (typeof v === 'string') (base.paths as Record<string, unknown>)[k] = v;
    }
  }
  if (Array.isArray(raw.taskSets)) {
    base.taskSets = raw.taskSets.filter(isRecord).map((s) => ({ name: String(s.name ?? ''), ...(typeof s.docs === 'string' ? { docs: s.docs } : {}), ...(isRecord(s.paths) ? { paths: s.paths as never } : {}) })).filter((s) => s.name);
  }
  // Preserve old model/provider strings inside notes when removed stanzas carried data.
  for (const r of MODEL_ROLES) {
    if (r === 'workhorse' || r === 'utility') continue;
    base.models[r] = DEFAULTS.models[r];
  }
  return { config: base, removed, notes };
}

/** `symphony migrate`: v1 JSON config -> commented YAML; optional state.json/progress seed into SQLite. */
export function migrateCommand(paths: Paths, opts: MigrateOptions): number {
  const { log } = opts;
  const legacy = paths.configLegacy;
  let migratedConfig = false;
  if (existsSync(legacy)) {
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(legacy, 'utf8')); }
    catch (e) { throw new Error(`${legacy}: invalid JSON (${(e as Error).message})`); }
    if (!isRecord(raw)) throw new Error(`${legacy}: expected a JSON object`);
    const { config, removed, notes } = convertV1Config(raw);
    const yamlPath = paths.config;
    if (existsSync(yamlPath)) {
      const backup = `${yamlPath}.bak-${Date.now()}`;
      renameSync(yamlPath, backup);
      log.info(`existing ${rel(paths.root, yamlPath)} backed up to ${rel(paths.root, backup)}`);
    }
    const header = [
      '# Symphony v2 configuration (converted from v1 JSON by symphony migrate)',
      removed.length ? `# Removed/refactored v1 stanzas: ${removed.join(', ')}` : '# No removed v1 stanzas were present.',
      ...notes.map((n) => `# ${n}`),
      '',
    ].join('\n');
    // Validate the converted config through the v2 loader before writing.
    const yamlBody = configToYaml(config);
    atomicWriteSync(yamlPath, `${header}${yamlBody}`);
    try {
      loadConfig(paths, {});
    } catch (e) {
      log.warn(`converted config validation warning: ${(e as Error).message}`);
    }
    log.info(`wrote ${rel(paths.root, yamlPath)}`);
    if (removed.length) log.info(`removed/refactored stanzas: ${removed.join(', ')}`);
    for (const n of notes) log.info(n);
    migratedConfig = true;
  } else if (existsSync(paths.config) || existsSync(paths.configYml)) {
    log.info(`no legacy ${rel(paths.root, legacy)} found; YAML config already present`);
  } else {
    log.info(`no legacy config at ${rel(paths.root, legacy)} and no YAML config found`);
  }

  if (opts.seed !== false) {
    const stateFile = paths.state;
    const progressDir = paths.progressDir;
    const hasState = existsSync(stateFile);
    const hasProgress = existsSync(progressDir);
    if (hasState || hasProgress) {
      const store = openStore(paths);
      try {
        let seededTasks = 0;
        let seededNotes = 0;
        if (hasState) {
          try {
            const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as { tasks?: Record<string, Record<string, unknown>> };
            for (const [id, t] of Object.entries(parsed.tasks ?? {})) {
              if (!isRecord(t)) continue;
              const rawStatus = String(t.status ?? 'pending');
              const status = rawStatus === 'running' ? 'pending' : rawStatus;
              store.upsertTask({
                id,
                taskSet: 'default',
                title: String(t.title ?? id),
                status,
                summary: typeof t.summary === 'string' ? t.summary : null,
                baseSha: typeof t.taskBaseSha === 'string' ? t.taskBaseSha : null,
                preTaskRef: typeof t.preTaskRef === 'string' ? t.preTaskRef : null,
                checkpointRef: typeof t.checkpointRef === 'string' ? t.checkpointRef : null,
              });
              const extra: Record<string, unknown> = {};
              if (typeof t.attempts === 'number') extra.attempts = t.attempts;
              if (typeof t.transientRetries === 'number') extra.transient_retries = t.transientRetries;
              if (Object.keys(extra).length) store.updateTask(id, 'default', extra);
              seededTasks += 1;
            }
          } catch (e) {
            log.warn(`could not seed tasks from state.json: ${(e as Error).message}`);
          }
        }
        if (hasProgress && store.listNotes({ taskSet: 'default', limit: 1 }).length === 0) {
          for (const name of readdirSync(progressDir).sort()) {
            if (!/\.md$/i.test(name)) continue;
            const content = readFileSync(join(progressDir, name), 'utf8').trim();
            if (!content) continue;
            const taskId = /^T?\d+/i.exec(name)?.[0].toUpperCase();
            store.addNote({
              taskSet: 'default',
              taskId: taskId ? (taskId.startsWith('T') ? taskId : `T${taskId.padStart(2, '0')}`) : null,
              category: 'handoff',
              title: `Migrated progress note ${name}`,
              content,
              scopePaths: [],
              tags: ['migrated'],
              importance: 2,
            });
            seededNotes += 1;
          }
        }
        log.info(`seeded SQLite: ${seededTasks} task(s), ${seededNotes} progress note(s) → ${rel(paths.root, paths.db)}`);
      } finally {
        store.close();
      }
    }
  }

  if (!migratedConfig && !existsSync(paths.state) && !existsSync(paths.progressDir)) {
    log.info('nothing to migrate');
  }
  return 0;
}
