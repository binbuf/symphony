import { existsSync } from 'node:fs';
import { activeAuxiliaryRoles } from '../advisor/index.js';
import { assertReadOnlyProvider } from '../agent-session.js';
import { assertControllerRoot } from '../daemon/lock.js';
import { isFlexVariant, resolveSession, resolveVerify, standardFlexVariant, type CliOverrides, type Config } from '../config.js';
import type { Check } from '../doctor.js';
import type { Paths } from '../paths.js';
import { assertReadOnlyExtraArgs } from '../providers/common.js';
import { getProvider } from '../providers/index.js';
import type { Provider } from '../providers/types.js';
import { inspectTaskSet } from '../store/index.js';
import { resolveBinary, UsageError } from '../util.js';
import { assertPilotSet, inspectRepository, validExpiry } from './identity.js';
import { assertPassiveGit,isolationBinding } from './windows.js';
import { operatorKeys } from './operator.js';

export const PILOT_NOTICE = 'trusted_local is inspection only without a ratified contract. Use contract check --set NAME first.';

export function assertStandardExecution(paths: Paths, config: Config, set = 'default'): void {
  if (config.execution.profile !== 'standard') throw new UsageError(PILOT_NOTICE);
  assertControllerRoot(paths);
  if (set === 'default') return; // reserved by the schema, no pilot can own this set
  if (inspectTaskSet(paths, set).workspace) throw new UsageError('Task set ' + set + ' is bound to a trusted_local workspace');
}

export function spendPolicy(provider: Provider) {
  if (provider.supportsBudget) return 'capped';
  if (provider.name === 'opencode' || provider.name === 'antigravity') return 'reporting-only';
  return 'unmetered';
}

const disclosure = {
  capped: 'provider-enforced per-call maximum (fake simulates it only)',
  'reporting-only': 'launch threshold only, the last call can overshoot the USD limit',
  unmetered: 'no dollar guarantee, unknown cost is not zero',
};

/** Metadata only. Do not invoke provider, auth, catalog, hooks or product commands. */
export function pilotChecks(paths: Paths, config: Config, mode: string, set = '', cli: CliOverrides = {}): Check[] {
  const checks: Check[] = [{ name: 'profile', level: 'warn', detail: PILOT_NOTICE + '. Provider auth and catalogs were not probed.' }];
  const fail = (detail: string) => checks.push({ name: 'pilot', level: 'fail', detail });
  const ok = (name: string, detail: string) => checks.push({ name, level: 'ok', detail });
  const { limits, goals } = config;
  if(config.execution.profile==='windows_appcontainer'){
    checks[0].detail='Windows AppContainer required for workers and candidate code. No host fallback.';
    try {
      isolationBinding();
      assertPassiveGit(paths.root);
      const registry=operatorKeys(paths);
      ok('operator','Ed25519 registry '+registry.hash+'. No private key required by this process.');
    }catch(e){fail((e as Error).message);}
    if(!config.verify.command || !/^node [a-zA-Z0-9_./-]+\.c?js$/.test(config.verify.command))
      fail('Windows isolation requires verify.command: node <relative-script.js>');
  }
  if (cli.budgetUsd !== undefined && (!Number.isFinite(cli.budgetUsd) || cli.budgetUsd <= 0)) fail('--budget must be finite and positive');
  if (mode !== 'goals') fail('trusted_local requires goals mode');
  if (cli.baseline !== undefined || cli.replan) fail('Cannot use --baseline or --replan with trusted_local');
  let managed:string[]=[];
  try {
    assertPilotSet(set);
    const matches = config.taskSets.filter(s => s.name.toLowerCase() === set.toLowerCase());
    if (matches.length !== 1 || matches[0].name !== set) fail('Select one unambiguous named task set');
    const state = inspectTaskSet(paths, set, true);
    managed = state.managed;
    if (state.workspace) fail('Task set ' + set + ' already bound to workspace ' + state.workspace.id);
    if (state.nonempty) fail('Cannot reuse nonempty task set ' + set);
  } catch (e) { fail((e as Error).message); }
  try {
    const repo = inspectRepository(paths, managed);
    ok('workspace', `Proposed private worktree under ${repo.repositoryDir} from ${repo.baseSha}. No merge or publication.`);
  } catch (e) { fail((e as Error).message); }

  if (config.git.checkpointMode !== 'ref') fail('git.checkpointMode must be ref');
  if (Object.values(config.hooks).some(Boolean)) fail('Disable lifecycle hooks for trusted_local');
  if (!goals.baselineVerifyOnStart) fail('Enable goals.baselineVerifyOnStart');
  if (!goals.requireVerificationOnStop) fail('Enable goals.requireVerificationOnStop');
  if (!goals.requireAdvisorStopApproval || !config.advisor.enabled) fail('Enable goals.requireAdvisorStopApproval and advisor.enabled');
  if (!goals.codeReview.enabled || goals.codeReview.cadence !== 'every_task') fail('Require goals.codeReview at every_task');
  if (!goals.artPass.enabled || goals.artPass.cadence === 'off') fail('Enable goals.artPass');
  if (!resolveVerify(config, undefined, paths.root)) fail('Supply verify.command or an inferred test script');
  for (const [key, value] of Object.entries({
    'limits.maxSessionsPerRun': limits.maxSessionsPerRun,
    'limits.maxMinutesPerRun': limits.maxMinutesPerRun,
    'flex.maxWaitMin': config.flex.maxWaitMin,
  })) {
    if (!Number.isFinite(value) || value <= 0) fail(key + ' must be finite and positive');
  }
  const ttl = limits.workspaceTtlHours;
  if (ttl !== undefined && !validExpiry(ttl)) fail('limits.workspaceTtlHours must give a valid future expiry');
  ok('limits', `${limits.maxSessionsPerRun} sessions, ${limits.maxMinutesPerRun} active minutes, ${config.flex.maxWaitMin} min flex wait, ` +
    (ttl === undefined ? 'no calendar expiry' : `${ttl} h calendar expiry`) +
    (limits.strictPerCallBudget ? ', strict per-call cap required' : ''));

  return [...checks, ...routeChecks(paths, config, cli)];
}

export function routeChecks(paths: Paths, config: Config, cli: CliOverrides): Check[] {
  const checks: Check[] = [];
  const fail = (detail: string) => checks.push({ name: 'route', level: 'fail', detail });
  const ok = (name: string, detail: string) => checks.push({ name, level: 'ok', detail });
  const { limits } = config;
  const policies = new Set<keyof typeof disclosure>();
  const resolvedBins = new Set<string>();
  const usd = Math.min(limits.maxCostUsdPerRun, cli.maxCostUsd ?? Infinity);
  const roles = [
    ...(['workhorse', 'art', 'escalation'] as const).map(role => ({ role, auxiliary: false })),
    ...activeAuxiliaryRoles(config, { mode: 'goals' }).map(role => ({ role, auxiliary: true })),
  ];
  for (const { role, auxiliary } of roles) {
    try {
      const { spec } = resolveSession(config, { cli, ...(auxiliary ? { role } : { assignedRole: role }) });
      const provider = getProvider(spec.providerName);
      const policy = spendPolicy(provider);
      policies.add(policy);
      const route = `${auxiliary ? 'read-only' : 'worker'} ${role} → ${provider.name} ${spec.model ?? ''}`;
      if (provider.name !== 'fake') fail(route + ' unavailable in fixture-only pilot profiles');
      if (!spec.model?.trim()) fail(route + ' requires a specific model');
      if (!resolvedBins.has(spec.bin)) {
        resolvedBins.add(spec.bin);
        if (!existsSync(resolveBinary(spec.bin, { cwd: paths.root }))) fail(route + ' binary not found: ' + spec.bin);
      }
      if (auxiliary) {
        assertReadOnlyProvider(provider);
        assertReadOnlyExtraArgs(provider.name, spec.extraArgs);
      }
      if (provider.supportsBudget && spec.extraArgs.some(a => /^--max-budget-usd(?:=|$)/i.test(a))) {
        fail(route + ' cannot override the budget through extraArgs');
      }
      const variants = new Set([spec.variant]);
      const flex = config.flex;
      if (!auxiliary && spec.variant && isFlexVariant(config, spec.variant) && (flex.onUnavailable === 'standard'
          || (flex.onUnavailable === 'wait' && flex.onMaxWaitExceeded === 'standard'))) {
        variants.add(standardFlexVariant(config, spec.variant));
      }
      for (const variant of variants) {
        const label = route + (variant ? '#' + variant : '') + (variant !== spec.variant ? ' (flex fallback)' : '');
        if (policy === 'unmetered' && !limits.acknowledgeUnmeteredRoutes.some(r =>
          r.provider === provider.name && r.model === spec.model && r.variant === variant)) {
          fail(label + ' requires explicit limits.acknowledgeUnmeteredRoutes');
        }
        ok('route', label + ' · ' + policy + (provider.name === 'fake' ? ' (simulated)' : '') +
          (auxiliary ? ' · ' + provider.readOnlyEnforcement : ''));
      }
    } catch (e) { fail(role + ' ' + (e as Error).message); }
  }
  if (policies.has('capped') || policies.has('reporting-only')) {
    if (!Number.isFinite(usd) || usd <= 0) fail('Metered routes require positive limits.maxCostUsdPerRun and any --max-cost');
    else ok('metered', `$${usd} cumulative` + (policies.has('capped') ? `, $${Math.min(usd, cli.budgetUsd ?? Infinity)} per-call maximum on capped routes` : ''));
  }
  const weakest = policies.has('unmetered') ? 'unmetered' : policies.has('reporting-only') ? 'reporting-only' : 'capped';
  if (limits.strictPerCallBudget && weakest !== 'capped') fail('limits.strictPerCallBudget requires capped providers on every route');
  if (policies.size) {
    ok('budget', `Least guarantee: ${weakest} · ${disclosure[weakest]}`);
    if (weakest === 'unmetered' && policies.has('reporting-only')) ok('reporting-only', disclosure['reporting-only']);
  }
  return checks;
}
