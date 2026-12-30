#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { adviseCommand } from './advisor/advise.js';
import { progressView,progressMarkdown } from './progress.js';
import { captureTree, acknowledgeFinding, acceptCommand, approveCommand, attentionCommand, briefCommand, clearHaltCommand, goalsCommand, initCommand, lintCommand, logsCommand, memoryCommand, resetCommand, statusCommand, steerCommand } from './commands.js';
import { DEFAULTS, findTaskSet, loadConfig, type CliOverrides, type Config } from './config.js';
import { formatChecks, runDoctor } from './doctor.js';
import { runCommand, runDaemon, stopCommand } from './daemon/index.js';
import { resolveExecutionMode } from './goals/index.js';
import type { RalphFlags } from './ralph/index.js';
import { createLogger } from './logger.js';
import { migrateCommand } from './migrate.js';
import { resolvePaths, taskSetOverrides, type PathOverrides } from './paths.js';
import { runAttach } from './tui/attach.js';
import { assertStandardExecution, PILOT_NOTICE } from './pilot/profile.js';
import { assertControllerRoot } from './daemon/lock.js';
import { UsageError, nowIso } from './util.js';

const HELP = `symphony v2 — daemon-first, Ralph-loop + Advisor task runner (roadmap & goal-driven modes)

Usage
  symphony run [flags]                 start the always-headless daemon (attach/wait/detach)
    [--mode roadmap|goals|auto]        execution mode (default from config: roadmap)
    [--goals PATH]                     path to GOALS.md (goals mode)
    [--baseline REF]                   explicit baseline git ref for goals-mode diff gates
    [--replan]                         recover from mid-task protected-doc edits & re-run Gap Analysis
    [--wait]                           wait for terminal status and exit with the daemon's exit code
    [--detach|--no-tui]                print daemon PID/run_id/attach/stop commands and exit 0
    [--foreground]                     run headless in-process (debug/container/test escape hatch)
    [--provider P] [--model M] [--model-provider P] [--variant V] [--role R]
    [--from T03] [--to T10] [--only T05,T06] [--retry] [--dry-run] [--safe]
    [--timeout-min N] [--max-tasks N] [--max-iterations N] [--budget USD] [--max-cost USD]
    [--clear-halt] [--set NAME] [--config PATH]
  symphony start [flags]               alias for \`symphony run --detach\`
  symphony attach [--set NAME]         open the Ink TUI (q/Ctrl-C detach; S opens Stop menu)
  symphony stop [--wrap-up] [--force]  graceful pause at next boundary, wrap up now, or force stop
  symphony status [--json|--markdown] [--mode M]  run/task/goal status and role-level cost attribution
  symphony capture-tree        print current non-protected goals revision for media
  symphony findings ack <key> --by NAME  acknowledge a subjective choice only
  symphony goals [--json] [--findings] live Goal Scorecard, Gap Analysis history, reviews & findings
  symphony logs [T05|D01]              list sessions or print a task's session log
  symphony doctor [--mode M]           preflight: Node>=24 FTS5, git, providers, catalog, read-only, verify
    trusted_local                     doctor or run --dry-run --set NAME, no provider calls
  symphony lint [--mode M]             check the docs package layout (ROADMAP or GOALS) and acceptance contracts
  symphony contract check --set NAME   calibrate the local pilot checks and show the digest
  symphony contract ratify --set NAME --digest HASH   authorize the checked contract
  symphony memory search "<query>"     search SQLite knowledge notes + decisions (FTS5)
  symphony memory notes [--task T05] [--path src/]
  symphony memory decisions [--pivots]
  symphony memory add --category C --title T --content "..." [--task T05] [--paths a,b] [--tags x,y]
  symphony memory export [--out docs/SUMMARY.md]
  symphony advise <file.md> --out <final.md> [--max-rounds N] [--context a,b]
                   [--author-role R] [--advisor-role R] [--transcript path]
  symphony advise --query "..." --out <doc.md>
  symphony migrate [--no-seed]         convert v1 JSON config → YAML; seed SQLite from state/progress
  symphony init [--mode roadmap|goals] scaffold docs/ package (ROADMAP or GOALS, design/, adr/) + YAML config
  symphony accept T05|D01 [--note "..."] human sign-off on a blocked/failed task
  symphony reject G01|--global criterion --by NAME --digest HASH  retire a pending pilot package
  symphony approve T05|G01|--global [criterion] [--by "name"] [--note "..."]
  symphony attention [--json]          show tasks/runs waiting for a human
  symphony steer T05|D01|G01|--global "note" [--by "name"]  [--duration once|until_resolved|project] [--resolve ID]
  symphony reset T05|D01 [--revert] | --all
  symphony clear-halt
  symphony brief [--mode roadmap|goals] print a paste-ready planning-package prompt
  symphony --version                   print the version

Model roles: workhorse · art · escalation · author · advisor · utility.
Precedence: CLI flags > SYMPHONY_* env > human task front matter > Ralph/Advisor assigned role > models.workhorse.
Exit codes: 0 done/paused · 1 unexpected error · 2 blocked/failed · 3 halted · 4 usage/preflight · 5 advise_unconverged.
`;

export const VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : 'dev';
  } catch {
    return 'dev';
  }
})();

const COMMANDS = new Set([
  'contract',
  'run', 'start', 'attach', 'stop', 'status', 'goals', 'logs', 'doctor', 'lint', 'init', 'accept', 'approve','reject',
  'attention', 'steer', 'findings', 'capture-tree', 'reset', 'clear-halt', 'brief', 'memory', 'advise', 'migrate', 'help', '__daemon',
]);

function effectiveOverrides(config: Config, setName: string | undefined, configPath: string, goalsPath?: string): PathOverrides {
  const extra = goalsPath ? { goals: goalsPath } : {};
  if (setName === undefined) return { ...config.paths, ...extra };
  const set = findTaskSet(config, setName);
  if (!set) {
    const known = config.taskSets.map((s) => s.name);
    throw new UsageError(`--set ${setName}: no such task set. ${known.length ? `Known sets: ${known.join(', ')}` : `none are defined; add one to the "taskSets" array of ${configPath}`}.`);
  }
  return { ...taskSetOverrides(config.paths, set.name, set.paths ?? {}), ...extra };
}

function allDocsDirs(root: string, config: Config): string[] {
  return [
    resolvePaths(root, config.paths).docs,
    ...config.taskSets.map((s) => resolvePaths(root, taskSetOverrides(config.paths, s.name, s.paths ?? {})).docs),
  ];
}

function numeric(v: string | undefined, flag: string, opts: { min?: number; positive?: boolean } = {}): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new UsageError(`${flag} must be a number`);
  if (opts.positive && !(n > 0)) throw new UsageError(`${flag} must be a positive number`);
  if (opts.min !== undefined && !(n >= opts.min)) throw new UsageError(`${flag} must be at least ${opts.min}`);
  return n;
}

/** Build child-daemon args from the original CLI invocation, stripping lifecycle-only flags. */
function daemonChildArgs(argv: string[], cmd: string, pathsRoot: string, v: Record<string, unknown>): string[] {
  const boolFlags = new Set([
    '--wait', '--detach', '--no-tui', '--tui', '--foreground', '--daemon', '--help', '-h', '--version', '-V',
    '--no-seed', '--wrap-up', '--force',
  ]);
  const out: string[] = [];
  let removedCmd = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!removedCmd && a === cmd) { removedCmd = true; continue; }
    if (boolFlags.has(a)) continue;
    if (a === '--no-tui' || a === '--tui') continue;
    // Drop --flag=value forms of lifecycle-only booleans.
    if (/^--(wait|detach|no-tui|tui|foreground|daemon)=/.test(a)) continue;
    out.push(a);
  }
  if (v.root === undefined) out.push('--root', pathsRoot);
  return out;
}

export async function main(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'V' },
      root: { type: 'string' },
      set: { type: 'string' },
      config: { type: 'string' },
      mode: { type: 'string' },
      goals: { type: 'string' },
      digest: { type: 'string' },
      'decision-file': { type:'string' },
      baseline: { type: 'string' },
      replan: { type: 'boolean' },
      global: { type: 'boolean' },
      findings: { type: 'boolean' },
      provider: { type: 'string' },
      model: { type: 'string' },
      'model-provider': { type: 'string' },
      variant: { type: 'string' },
      role: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      only: { type: 'string' },
      retry: { type: 'boolean' },
      'continue-on-failure': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      safe: { type: 'boolean' },
      'timeout-min': { type: 'string' },
      'max-tasks': { type: 'string' },
      'max-iterations': { type: 'string' },
      budget: { type: 'string' },
      'max-cost': { type: 'string' },
      'clear-halt': { type: 'boolean' },
      tui: { type: 'boolean' },
      'no-tui': { type: 'boolean' },
      detach: { type: 'boolean' },
      wait: { type: 'boolean' },
      daemon: { type: 'boolean' },
      foreground: { type: 'boolean' },
      'run-id': { type: 'string' },
      'wrap-up': { type: 'boolean' },
      force: { type: 'boolean' },
      note: { type: 'string' },
      by: { type: 'string' }, duration:{type:'string'},resolve:{type:'string'},
      all: { type: 'boolean' },
      revert: { type: 'boolean' },
      json: { type: 'boolean' },project:{type:'boolean'},markdown:{type:'boolean'},
      'no-seed': { type: 'boolean' },
      // advise
      out: { type: 'string' },
      query: { type: 'string' },
      'max-rounds': { type: 'string' },
      context: { type: 'string' },
      'author-role': { type: 'string' },
      'advisor-role': { type: 'string' },
      transcript: { type: 'string' },
      advise: { type: 'boolean' },
      // memory
      task: { type: 'string' },
      path: { type: 'string' },
      category: { type: 'string' },
      title: { type: 'string' },
      content: { type: 'string' },
      paths: { type: 'string' },
      tags: { type: 'string' },
      importance: { type: 'string' },
      pivots: { type: 'boolean' },
      limit: { type: 'string' },
      strategy: { type: 'string' },
      apply: { type: 'boolean' },
      into: { type: 'string' },
      direction: { type: 'string' },
      'allow-id-reuse': { type: 'boolean' },
      'reset-state': { type: 'boolean' },
      prompt: { type: 'string' },
    },
  });
  let cmd = v.advise ? 'advise' : (positionals[0] ?? 'help');
  if (v.version) { process.stdout.write(`${VERSION}\n`); return 0; }
  if (v.help || cmd === 'help') { process.stdout.write(HELP); return 0; }
  if (!COMMANDS.has(cmd)) throw new UsageError(`unknown command "${cmd}"\n\n${HELP}`);
  assertControllerRoot(resolvePaths(v.root));

  const timeoutMin = numeric(v['timeout-min'], '--timeout-min', { positive: true });
  const maxTasks = numeric(v['max-tasks'], '--max-tasks', { min: 0 });
  const maxIterations = numeric(v['max-iterations'], '--max-iterations', { min: 0 });
  const budgetUsd = numeric(v.budget, '--budget', { positive: true });
  const maxCostUsd = numeric(v['max-cost'], '--max-cost', { min: 0 });
  const cli: CliOverrides = {
    mode: v.mode,
    goalsPath: v.goals,
    baseline: v.baseline,
    replan: v.replan,
    role: v.role,
    provider: v.provider,
    model: v.model,
    modelProvider: v['model-provider'],
    variant: v.variant,
    timeoutMin,
    maxTasks,
    maxIterations,
    budgetUsd,
    maxCostUsd,
    safe: v.safe,
    configPath: v.config,
  };

  // Commands that work before/without loading a full config or roadmap.
  if (cmd === 'migrate') {
    const paths = resolvePaths(v.root);
    const log = createLogger(undefined);
    return migrateCommand(paths, { log, seed: v['no-seed'] !== true });
  }
  if (cmd === 'init' || cmd === 'brief') {
    if (v.mode !== undefined && v.mode !== 'roadmap' && v.mode !== 'goals') {
      throw new UsageError(`${cmd}: --mode must be "roadmap" or "goals"`);
    }
    const base = resolvePaths(v.root);
    let cfg: Config = DEFAULTS;
    try { cfg = loadConfig(base, cli).config; } catch { /* scaffolding can proceed with defaults */ }
    const paths = resolvePaths(v.root, effectiveOverrides(cfg, v.set, base.config, v.goals));
    const log = createLogger(undefined);
    const targetMode = v.mode === 'goals' ? 'goals' : v.mode === 'roadmap' ? 'roadmap'
      : (cfg.execution.mode === 'goals' || cfg.execution.profile !== 'standard' ? 'goals' : 'roadmap');
    return cmd === 'init'
      ? initCommand(paths, log, { design: cfg.context.designDocs, mode: targetMode })
      : briefCommand(paths, log, { design: cfg.context.designDocs, mode: targetMode, pilot:cfg.execution.profile !== 'standard' });
  }

  const base = resolvePaths(v.root);
  const loaded = loadConfig(base, cli);
  const { config, warnings: cfgWarnings, fileExists: cfgExists, configPath } = loaded;
  const paths = resolvePaths(v.root, effectiveOverrides(config, v.set, base.config, v.goals));
  const pilot = config.execution.profile !== 'standard';
  if (cmd==='contract') {
    if(positionals.length!==2 || resolveExecutionMode(paths,config,{cli,taskSet:v.set})!=='goals')
      throw new UsageError('Use contract check or contract ratify in goals mode',4);
    const {contractCommand} = await import('./goals/contract.js');
    return contractCommand({paths,config,cli,taskSet:v.set ?? '',configPath,principal:v.by,decisionFile:v['decision-file']},positionals[1],v.digest,
      line=>process.stdout.write(line+'\n'));
  }
  if (pilot && cmd === 'run' && v['dry-run']) cmd = 'doctor';
  // Legacy status, goals and memory readers also open a writable store and migrate it.
  if (pilot && !['doctor','lint','stop','run','start','__daemon','status','goals','approve','reject'].includes(cmd)) throw new UsageError(PILOT_NOTICE);
  if(!pilot && cmd==='reject')throw new UsageError('reject requires a pending pilot decision',4);
  if (pilot && (cmd==='approve'||cmd==='reject' || cmd==='status' || cmd==='goals')) {
    const {withPilot}=await import('./pilot/authorization.js');
    const {pilotDecision,pilotStatus}=await import('./pilot/stop.js');
    return withPilot({paths,config,cli,taskSet:v.set},w=>{
      if(cmd==='approve'||cmd==='reject') pilotDecision(w,v.digest,v.global?'__goals_global__':positionals[1],
        v.global?positionals[1]:positionals[2],v.by,v['decision-file'],cmd==='reject');
      const status=pilotStatus(w,config,cli);
      if(v.markdown || v.json){
        const p=progressView(w.store,w.row.task_set,'goals');
        process.stdout.write((v.json?JSON.stringify({progress:p,status}):progressMarkdown(p))+'\n');
      }else process.stdout.write(status+'\n');
      return 0;
    });
  }
  if(cmd==='capture-tree'){
    if(positionals.length!==1)throw new UsageError('Use symphony capture-tree',4);
    assertStandardExecution(paths,config,v.set);
    process.stdout.write(captureTree(paths,config,v.set)+'\n');
    return 0;
  }
  if (!pilot && (['run', 'start', '__daemon', 'accept', 'approve', 'findings', 'reset', 'steer', 'advise', 'clear-halt'].includes(cmd)
      || (cmd === 'memory' && ['add', 'export'].includes(positionals[1])))) {
    assertStandardExecution(paths, config, v.set);
  }
  const log = createLogger(pilot || cmd === 'doctor' ? undefined : paths.log);
  cfgWarnings.forEach((w) => log.warn(w));
  if (!cfgExists && cmd !== 'doctor' && cmd !== 'advise') log.info(`no YAML config found (${paths.config}); using defaults`);

  if(cmd==='findings'){
    if(positionals[1]!=='ack'||positionals.length!==3)throw new UsageError('Use symphony findings ack <key> --by <name>',4);
    const code=acknowledgeFinding(paths,positionals[2],v.by??'',v.set);
    log.plain('Owner choice acknowledged.');
    return code;
  }
  if (cmd === 'advise') {
    const input = v.advise ? positionals[0] : positionals[1];
    const maxRounds = numeric(v['max-rounds'], '--max-rounds', { positive: true });
    if (maxRounds !== undefined && !Number.isInteger(maxRounds)) throw new UsageError('--max-rounds must be a whole number');
    return adviseCommand(paths, config, {
      ...(input ? { input } : {}),
      ...(v.query ? { query: v.query } : {}),
      ...(v.out ? { out: v.out } : {}),
      ...(maxRounds !== undefined ? { maxRounds } : {}),
      ...(v.context ? { context: v.context.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
      ...(v['author-role'] ? { authorRole: v['author-role'] } : {}),
      ...(v['advisor-role'] ? { advisorRole: v['advisor-role'] } : {}),
      ...(v.transcript ? { transcript: v.transcript } : {}),
    }, log);
  }

  if (cmd === 'stop') {
    return stopCommand(paths, log, { wrapUp: v['wrap-up'] === true, force: v.force === true });
  }
  if (cmd === 'attach') {
    return runAttach({ paths, log, taskSet: v.set });
  }
  if (cmd === 'status') {
    return statusCommand(paths, config, log, v.json === true, v.set, { cli,markdown:v.markdown });
  }
  if (cmd === 'goals') {
    return goalsCommand(paths, config, log, { markdown:v.markdown,json: v.json === true, findings: v.findings === true, taskSet: v.set });
  }
  if (cmd === 'logs') {
    return logsCommand(paths, positionals[1], log, v.set ?? 'default');
  }
  if (cmd === 'lint') {
    const { lintDocs, formatLint } = await import('./lint.js');
    let lintMode: 'roadmap' | 'goals' | 'auto' = config.execution.mode;
    try {
      lintMode = resolveExecutionMode(paths, config, { cli, taskSet: v.set });
    } catch {
      if (cli.mode === 'roadmap' || cli.mode === 'goals' || cli.mode === 'auto') lintMode = cli.mode;
    }
    const report = lintDocs(paths, {
      design: config.context.designDocs,
      mode: lintMode,
      skipDirs: allDocsDirs(paths.root, config),
      provider: config.models.workhorse && 'provider' in config.models.workhorse ? config.models.workhorse.provider : undefined,
    });
    formatLint(report).forEach((l) => log.plain(l));
    if(pilot) {
      const {loadContract} = await import('./goals/contract.js');
      try { loadContract(paths,config); }
      catch(e) {log.plain((e as Error).message);return 2;}
    }
    return report.ok ? 0 : 2;
  }
  if (cmd === 'doctor') {
    const { parseRoadmap } = await import('./roadmap.js');
    const { discoverTasks } = await import('./tasks.js');
    const { existsSync } = await import('node:fs');
    let taskCount: number | undefined;
    let roadmapError: string | undefined;
    if (!pilot && existsSync(paths.roadmap)) {
      try {
        const rm = parseRoadmap(readFileSync(paths.roadmap, 'utf8'));
        taskCount = discoverTasks(paths, rm).tasks.length;
      } catch (e) { roadmapError = (e as Error).message; }
    }
    const checks = runDoctor({ paths, config, cli, taskSet: v.set, taskCount, roadmapError });
    formatChecks(checks).forEach((l) => log.plain(l));
    return checks.some((c) => c.level === 'fail') ? 4 : 0;
  }
  if (cmd === 'accept') {
    const ids = positionals.slice(1).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean);
    if (!ids.length) throw new UsageError('accept: give one or more task ids, e.g. symphony accept T05');
    return acceptCommand(paths, ids, v.note, log, v.set ?? 'default');
  }
  if (cmd === 'approve') {
    if (v.global === true) {
      return approveCommand(paths, '__goals_global__', positionals[1], { approver: v.by, note: v.note, global: true, config, log, taskSet: v.set, cli });
    }
    const id = positionals[1];
    if (!id) throw new UsageError('approve: give a task/goal id or --global, e.g. symphony approve T05 [criterion] --by "name" or symphony approve G01 [criterion]');
    return approveCommand(paths, id, positionals[2], { approver: v.by, note: v.note, config, log, taskSet: v.set, cli });
  }
  if (cmd === 'attention') {
    return attentionCommand(paths, log, v.json === true, v.set ?? 'default');
  }
  if (cmd === 'steer') {
    if (v.global === true) {
      return steerCommand(paths, '__global__', positionals.slice(1).join(' '), { duration:v.duration,resolve:v.resolve,by: v.by, global: true, log, taskSet: v.set });
    }
    const id = positionals[1];
    if (!id) throw new UsageError('steer: give a task/goal id or --global and a note, e.g. symphony steer T05 "note" or symphony steer --global "prioritize G02"');
    return steerCommand(paths, id, positionals.slice(2).join(' '), { duration:v.duration,resolve:v.resolve,by: v.by, log, taskSet: v.set });
  }
  if (cmd === 'reset') {
    const id = positionals[1];
    if (!id && v.all !== true) throw new UsageError('reset: give a task id, e.g. symphony reset T05 [--revert], or --all to clear everything');
    return resetCommand(paths, id, { revert: v.revert === true, all: v.all === true, log, commitTemplate: config.git.commitMessageTemplate, taskSet: v.set });
  }
  if (cmd === 'clear-halt') {
    return clearHaltCommand(paths, log);
  }
  if (cmd === 'memory') {
    const action = positionals[1];
    const rest = positionals.slice(2);
    const importance = numeric(v.importance, '--importance', { min: 1 });
    if (importance !== undefined && importance > 3) throw new UsageError('--importance must be 1, 2, or 3');
    const limit = numeric(v.limit, '--limit', { min: 1 });
    return memoryCommand(paths, action, rest, {
      modeScope:v.project?'project':v.mode==='goals'||(!v.mode && config.execution.mode==='goals')?'goals':'roadmap',
      json: v.json === true,
      task: v.task,
      path: v.path,
      category: v.category,
      title: v.title,
      content: v.content,
      paths: v.paths ? v.paths.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      tags: v.tags ? v.tags.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      importance,
      out: v.out,
      pivots: v.pivots === true,
      limit,
      taskSet: v.set,
    }, log);
  }

  const flags: RalphFlags = {
    from: v.from,
    to: v.to,
    only: v.only?.split(',').map((s) => s.trim()).filter(Boolean),
    retry: v.retry === true,
    clearHalt: v['clear-halt'] === true,
    dryRun: v['dry-run'] === true,
    maxTasks,
    maxIterations,
    replan: v.replan === true,
    baseline: v.baseline,
  };

  if (cmd === '__daemon') {
    if(pilot) (await import('./pilot/authorization.js')).requireRegistry(paths);
    const runId = v['run-id'];
    if (!runId) throw new UsageError('__daemon requires --run-id');
    // The launcher already validated the live model catalog and read-only roles; avoid repeating slow
    // network catalog probes inside the startup-ack window when spawned by `run`/`start`.
    if (!pilot && process.env.SYMPHONY_PREFLIGHT_DONE !== '1') {
      const { assertValidModelCatalog } = await import('./catalog.js');
      const { assertAuxiliaryReadOnly } = await import('./advisor/index.js');
      const resolvedMode = resolveExecutionMode(paths, config, { cli, taskSet: v.set });
      assertValidModelCatalog(config, { cwd: paths.root });
      assertAuxiliaryReadOnly(config, [], { mode: resolvedMode });
    }
    return runDaemon({ paths, config, cli, flags, runId, taskSet: v.set ?? 'default', log });
  }

  if (cmd === 'start') {
    cmd = 'run';
    // start is a thin alias for run --detach
    const childArgs = daemonChildArgs(argv, 'start', paths.root, v as Record<string, unknown>);
    return runCommand({
      paths,
      config,
      cli,
      flags,
      log,
      cliEntry: fileURLToPath(import.meta.url),
      childArgs,
      detach: true,
      noTui: true,
      foreground: false,
      taskSet: v.set,
    });
  }

  if (cmd === 'run') {
    if (v.wait && v.foreground) throw new UsageError('--wait and --foreground cannot be combined');
    if (v.wait && v.detach) throw new UsageError('--wait and --detach cannot be combined');
    const childArgs = daemonChildArgs(argv, 'run', paths.root, v as Record<string, unknown>);
    return runCommand({
      paths,
      config,
      cli,
      flags,
      log,
      cliEntry: fileURLToPath(import.meta.url),
      childArgs,
      detach: v.detach === true || v.daemon === true,
      wait: v.wait === true,
      noTui: v['no-tui'] === true,
      foreground: v.foreground === true,
      taskSet: v.set,
      attachTui: async () => {
        const { runTui } = await import('./tui/index.js');
        await runTui({ paths, log, taskSet: v.set });
        return 0;
      },
    });
  }

  throw new UsageError(`unknown command "${cmd}"\n\n${HELP}`);
}

function isEntryPoint(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return resolve(arg) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (isEntryPoint()) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; setTimeout(() => process.exit(code), 250).unref(); })
    .catch((e: unknown) => {
      if (e instanceof UsageError) { process.stderr.write(`symphony: ${e.message}\n`); process.exitCode = e.exitCode; return; }
      if (e instanceof Error && e.name === 'TypeError' && /Unknown option|Option .* argument/.test(e.message)) { process.stderr.write(`symphony: ${e.message}\n\n${HELP}`); process.exitCode = 4; return; }
      process.stderr.write(`symphony: unexpected error: ${(e as Error)?.stack ?? String(e)}\n`);
      process.exitCode = 1;
    });
}

export { nowIso };
