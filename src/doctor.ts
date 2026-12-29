import { requireInputs } from './media.js';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { activeAuxiliaryRoles, assertAuxiliaryReadOnly } from './advisor/index.js';
import { validateModelCatalog } from './catalog.js';
import { MODEL_ROLES, resolveRole, resolveSession, resolveVerify, type CliOverrides, type Config } from './config.js';
import { dirtyFiles, gitAvailable, gitToplevel } from './git.js';
import { loadGoalsDoc, resolveExecutionMode } from './goals/index.js';
import { pidAlive, readDaemonLock } from './daemon/lock.js';
import { rel, stopPresent, type Paths } from './paths.js';
import { getProvider } from './providers/index.js';
import { opencodeVersionWarning } from './providers/opencode.js';
import { resolveSpawn } from './spawn.js';
import { checkSqliteCapabilities } from './store/index.js';
import { isPathLike, resolveBinary } from './util.js';
import { slackProblem } from './slack.js';
import { assertStandardExecution, pilotChecks } from './pilot/profile.js';
import { companionPath, loadContract } from './goals/contract.js';

export interface Check { name: string; level: 'ok' | 'warn' | 'fail'; detail: string }

export interface DoctorInput {
  paths: Paths;
  config: Config;
  cli?: CliOverrides;
  taskSet?: string;
  taskCount?: number;
  roadmapError?: string;
  skipRoadmap?: boolean;
  skipAuth?: boolean;
  skipCatalog?: boolean;
  ignoreHalt?: boolean;
  [key: string]: unknown;
}

function probe(bin: string, args: string[], opts: { timeoutMs?: number; cwd?: string } = {}): { ok: boolean; enoent: boolean; timedOut: boolean; out: string } {
  const launch = resolveSpawn(bin, args, { cwd: opts.cwd });
  const r = spawnSync(launch.command, launch.args, {
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 15_000,
    env: process.env,
    cwd: opts.cwd,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  const enoent = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  const timedOut = r.error !== undefined && /ETIMEDOUT/.test(String((r.error as NodeJS.ErrnoException).code ?? ''));
  const all = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim();
  let out = all.split('\n').filter(Boolean).slice(-1)[0] ?? '';
  try {
    const j = JSON.parse((r.stdout ?? '').trim()) as Record<string, unknown>;
    const pick = ['loggedIn', 'authenticated', 'status', 'authMethod', 'apiProvider'].filter((k) => j[k] !== undefined && typeof j[k] !== 'object');
    if (pick.length) out = pick.map((k) => `${k}=${String(j[k])}`).join(' ');
  } catch { /* not JSON */ }
  return { ok: r.status === 0, enoent, timedOut, out };
}

export function runDoctor(i: DoctorInput): Check[] {
  const checks: Check[] = [];
  const add = (name: string, level: Check['level'], detail: string) => checks.push({ name, level, detail });
  const { config, paths } = i;
  const pilot = config.execution.profile !== 'standard';
  if (config.advisor.enabled) {
    const { enabled, maxRebuttals } = config.advisor.adjudication;
    const route = (role: typeof config.advisor.authorRole) => {
      const spec = resolveSession(config, { role, cli: i.cli, readOnly: true }).spec;
      return spec.model?.trim() ? spec.providerName.trim().toLowerCase() + '/' + spec.model.trim().toLowerCase() : undefined;
    };
    const author = route(config.advisor.authorRole), reviewer = route(config.advisor.advisorRole);
    const independent = author && reviewer && author !== reviewer;
    add(
      'adjudication',
      enabled && maxRebuttals && !independent ? 'warn' : 'ok',
      !enabled || !maxRebuttals
        ? 'Execution rebuttals disabled'
        : independent
        ? 'One read-only rebuttal per blocking decision, up to two turns plus one correction per turn'
        : 'Author and Advisor share a route. Execution rebuttals on that route are unavailable.',
    );
  }
  if (!pilot && i.taskSet) {
    try { assertStandardExecution(paths, config, i.taskSet); }
    catch (e) { return [{ name: 'profile', level: 'fail', detail: (e as Error).message }]; }
  }

  // Runtime baseline: Node >= 24 LTS with node:sqlite FTS5.
  const caps = checkSqliteCapabilities();
  add('node', caps.ok ? 'ok' : 'fail', caps.ok
    ? `node ${process.versions.node} · node:sqlite WAL + FTS5 available`
    : `node ${process.versions.node}: ${caps.reason ?? 'node:sqlite/FTS5 unavailable'}`);

  if (!gitAvailable()) add('git', 'fail', 'git not found on PATH');
  else if (!pilot) {
    const top = gitToplevel(paths.root);
    if (!top) add('git', 'fail', `${paths.root} is not inside a git repository (run git init)`);
    else if (top !== paths.root) add('git', 'warn', `project root is inside a repo rooted at ${top}; commits go there`);
    else add('git', 'ok', `repository at ${top}`);
    const dirty = dirtyFiles(paths.root);
    if (dirty.length) add('worktree', 'warn', `${dirty.length} uncommitted change${dirty.length === 1 ? '' : 's'}; the first task's commit will sweep them in`);
    else if (top) add('worktree', 'ok', 'clean');
  }

  let mode: 'roadmap' | 'goals' = 'roadmap';
  let modeError: string | undefined;
  try {
    mode = resolveExecutionMode(paths, config, { cli: i.cli, taskSet: i.taskSet, allowMissing: true });
    add('mode', 'ok', `execution mode: ${mode}`);
  } catch (e) {
    modeError = (e as Error).message;
    add('mode', 'fail', modeError);
  }

  if (i.skipRoadmap) { /* prepare/lint helper */ }
  else if (mode === 'goals') {
    if (!existsSync(paths.goals)) {
      add('goals', 'fail', `${paths.goals} missing (run: symphony init --mode goals)`);
    } else {
      try {
        const doc = loadGoalsDoc(paths.goals, { maxBytes: config.goals.maxGoalsBytes });
        const mustCount = doc.goals.filter((g) => g.priority === 'must').length;
        add('goals', doc.warnings.length ? 'warn' : 'ok', `${doc.goals.length} goal(s) (${mustCount} must)${doc.warnings.length ? ` · ${doc.warnings.length} warning(s)` : ''}`);
      } catch (e) {
        add('goals', 'fail', (e as Error).message);
      }
    }
    if (!existsSync(paths.designDir)) add('design', 'warn', `${rel(paths.root, paths.designDir)}/ missing; architecture specs live there`);
    else add('design', 'ok', `${rel(paths.root, paths.designDir)}/ present`);
  } else if (i.roadmapError) add('roadmap', 'fail', i.roadmapError);
  else if (!existsSync(paths.roadmap)) add('roadmap', 'warn', `${paths.roadmap} missing (run: symphony init; standalone \`symphony advise\` does not need it)`);
  else if (i.taskCount === 0) add('roadmap', 'warn', 'ROADMAP.md has no task bullets yet');
  else add('roadmap', 'ok', `${i.taskCount ?? '?'} task${i.taskCount === 1 ? '' : 's'}`);

  if (pilot) {
    checks.push(...pilotChecks(paths, config, mode, i.taskSet, i.cli));
    if (!existsSync(companionPath(paths))) add('contract','warn','Missing GOALS.contract.json. Execution requires a ratified contract.');
    else try {
      const draft = loadContract(paths,config);
      add('contract','ok',draft.scenarios.length+' mapped scenarios. Calibration and ratification are separate.');
    } catch(e) {add('contract','fail',(e as Error).message);}
  }
  else checks.push(...providerChecks(i, mode));
  return finishChecks(i, mode, checks);
}

function providerChecks(i: DoctorInput, mode: 'goals' | 'roadmap'): Check[] {
  const { config, paths } = i;
  const checks: Check[] = [];
  const add = (name: string, level: Check['level'], detail: string) => checks.push({ name, level, detail });
  // Providers & model catalog validation for every configured role.
  const seenProviders = new Set<string>();
  for (const role of MODEL_ROLES) {
    const spec = resolveRole(config, role);
    const provider = getProvider(spec.provider);
    const bin = config.providers[spec.provider]?.bin ?? spec.provider;
    const where = `models.${role} (${spec.provider}${spec.model ? ` · ${spec.model}` : ''}${spec.variant ? ` · ${spec.variant}` : ''})`;
    if (!seenProviders.has(`${spec.provider}\0${bin}`)) {
      seenProviders.add(`${spec.provider}\0${bin}`);
      if (provider.name === 'fake') {
        add('provider', 'ok', `fake provider (fixture replay) · ${where}`);
      } else {
        const explicit = isPathLike(bin);
        const target = resolveBinary(bin, { cwd: paths.root });
        if (explicit && !existsSync(target)) {
          add('provider', 'fail', `configured binary ${bin} not found at ${target} (provider ${provider.name}); fix providers.${provider.name}.bin`);
        } else {
          const v = probe(bin, ['--version'], { cwd: paths.root });
          if (v.enoent) add('provider', 'fail', `${bin} not found on PATH (provider ${provider.name}); set providers.${provider.name}.bin`);
          else if (v.timedOut) add('provider', 'warn', `${bin} --version did not answer within 15 s`);
          else add('provider', v.ok ? 'ok' : 'warn', `${provider.name} via ${bin}${v.out ? ` (${v.out})` : ''} · ${where}`);
          if (provider.name === 'opencode' && v.ok) {
            const warning = opencodeVersionWarning(v.out);
            if (warning) add('opencode', 'warn', warning);
          }
          if (!v.enoent && !i.skipAuth) {
            if (provider.authCheckArgs) {
              const a = probe(bin, provider.authCheckArgs, { cwd: paths.root });
              if (a.timedOut) add('auth', 'warn', `${bin} ${provider.authCheckArgs.join(' ')} did not answer within 15 s`);
              else add('auth', a.ok ? 'ok' : 'fail', a.ok ? `authenticated (${provider.name})${a.out ? ` (${a.out.slice(0, 120)})` : ''}` : `not authenticated (${provider.name}): ${a.out || 'non-zero exit'}`);
            } else add('auth', 'warn', `${provider.name}: no auth probe available; first session will tell`);
          }
        }
      }
    }
  }

  if (!i.skipCatalog) {
    const results = validateModelCatalog(config, { cwd: paths.root, refresh: false });
    for (const r of results) {
      if (r.ok && r.checked) add(`model:${r.role}`, 'ok', `${r.provider} · ${r.model}${r.variant ? `#${r.variant}` : ''} confirmed in live catalog`);
      else if (r.ok && !r.checked) add(`model:${r.role}`, 'warn', `${r.provider} · ${r.model}: catalog unavailable (${r.error ?? 'not exposed'}); validated only when provider exposes one`);
      else add(`model:${r.role}`, 'fail', r.error ?? `model ${r.model} not found`);
    }
  }

  // Fail-closed read-only enforcement & config consistency for all active auxiliary roles.
  try {
    assertAuxiliaryReadOnly(config, [], { mode });
    const roles = activeAuxiliaryRoles(config, { mode });
    const details = roles.map((r) => {
      const spec = resolveRole(config, r);
      const p = getProvider(spec.provider);
      return `${r}→${spec.provider} (${p.readOnlyEnforcement})`;
    }).join(', ');
    add('read-only', 'ok', `auxiliary sessions fail-closed read-only: ${details || '(none active)'}`);
  } catch (e) {
    add('read-only', 'fail', (e as Error).message);
  }

  return checks;
}

function finishChecks(i: DoctorInput, mode: 'goals' | 'roadmap', checks: Check[]): Check[] {
  const { config, paths } = i;
  const add = (name: string, level: Check['level'], detail: string) => checks.push({ name, level, detail });
  const required=config.goals.artPass.requiredModalities ?? [];
  if(mode==='goals' && required.length){
    try{
      const reviewer=resolveSession(config,{role:config.goals.artPass.role,cli:i.cli}).spec;
      const artist=resolveSession(config,{assignedRole:'art',cli:i.cli}).spec;
      requireInputs(getProvider(reviewer.providerName),reviewer.model,required,true);
      const standard=config.execution.profile==='standard' && !!config.goals.artPass.captureManifest;
      if(!standard && required.includes('pdf'))throw new Error('No PDF capture adapter in the confirmation pilot');
      if(!standard && !(['image','audio','video'] as const).every(m=>required.includes(m)))
        throw new Error('Confirmation requires image, audio and video together');
      if(artist.providerName===reviewer.providerName && reviewer.model===artist.model)throw new Error('Independent media reviewer required');
      if((!standard && config.execution.profile!=='trusted_local')||!config.goals.artPass.enabled||config.goals.artPass.cadence==='off')
        throw new Error('Required media needs the trusted_local capture adapter and active review');
      add('media','ok',(standard?'Capture manifest review for ':'Fixture-only media delivery for ')+required.join(', '));
    }catch(e){add('media','fail',(e as Error).message);}
  }
  if (mode === 'goals' && !required.length && config.goals.artPass.enabled && config.goals.artPass.cadence !== 'off') {
    try {
      const reviewer = resolveSession(config, { role: config.goals.artPass.role, cli: i.cli }).spec;
      const artist = resolveSession(config, { assignedRole: 'art', cli: i.cli }).spec;
      const shared = artist.providerName === reviewer.providerName && artist.model === reviewer.model;
      add('art-review', 'warn', (shared ? 'Art reviewer is not independent of the artist. ' : '') +
        'Native multimodal delivery is unverified. Source review alone cannot certify rendered media.');
    } catch (e) { add('art-review', 'fail', (e as Error).message); }
  }

  const verify = resolveVerify(config, undefined, paths.root);
  if (verify) add('verify', 'ok', `${verify.command} [${verify.source}]`);
  else add('verify', 'warn', 'no verify.command and no package.json test script: a task that reports "done" is not independently checked');

  add('context-mode', 'ok', 'delegate per-session MCP/tool context optimization to the mksglu/context-mode plugin in your agent harness (Symphony no longer mutates MCP configs)');

  if (config.slack.enabled) {
    const s = config.slack;
    const problem = slackProblem(s, process.env);
    const target = s.channel ? `channel ${s.channel}` : s.user ? `user ${s.user}` : 'no target';
    const events = Object.entries(s.events).filter(([, on]) => on).map(([name]) => name).join(', ') || 'none';
    const detail = `Slack → ${target} (token from ${s.apiKeyEnv}) · events ${events}`;
    add('slack', problem ? 'warn' : 'ok', problem ? `slack is on but ${problem}; posts will be skipped until fixed. ${detail}` : detail);
  }

  if (stopPresent(paths)) add('stop', 'warn', `${rel(paths.root, paths.stop)} present; run pauses until it is removed`);
  const lock = readDaemonLock(paths);
  if (lock && pidAlive(lock.pid)) add('lock', 'fail', `another daemon owns this checkout (run ${lock.runId}, pid ${lock.pid}, task set ${lock.taskSet})`);
  else if (lock) add('lock', 'warn', `stale daemon lock from dead pid ${lock.pid} (run ${lock.runId}); next run will recover it safely`);
  else add('lock', 'ok', 'no daemon lock held');

  return checks;
}

export function formatChecks(checks: Check[]): string[] {
  const mark = { ok: '✓', warn: '!', fail: '✗' } as const;
  return checks.map((c) => `${mark[c.level]} ${c.name.padEnd(14)} ${c.detail}`);
}
