import {randomUUID} from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { runAgentSession } from '../agent-session.js';
import { MODEL_ROLES, type Config, type ModelRoleName } from '../config.js';
import type { Logger } from '../logger.js';
import { rel, type Paths } from '../paths.js';
import { openStore } from '../store/index.js';
import { UsageError, atomicWriteSync, ensureDir, nowIso, stamp } from '../util.js';
import { assertAuxiliaryReadOnly, runAdviseConvergence, type AdvisorSessionRunner } from './index.js';

export interface AdviseCliOptions {
  input?: string;
  query?: string;
  out?: string;
  maxRounds?: number;
  context?: string[];
  authorRole?: string;
  advisorRole?: string;
  transcript?: string;
}

function roleOverride(config: Config, raw: string | undefined, where: string): ModelRoleName | undefined {
  if (!raw) return undefined;
  if (!(MODEL_ROLES as readonly string[]).includes(raw)) {
    throw new UsageError(`${where}: unknown model role "${raw}"; expected one of ${MODEL_ROLES.join(', ')}`);
  }
  return raw as ModelRoleName;
}

function readContextPaths(paths: Paths, raw: string[] | undefined): string {
  if (!raw?.length) return '';
  const chunks: string[] = [];
  for (const entry of raw) {
    const p = resolve(paths.root, entry);
    if (!existsSync(p)) throw new UsageError(`--context: path not found: ${entry}`);
    const st = statSync(p);
    if (st.isDirectory()) {
      chunks.push(`### ${entry} (directory listing)\n`);
      continue;
    }
    const text = readFileSync(p, 'utf8');
    chunks.push(`### ${rel(paths.root, p)}\n${text.slice(0, 60_000)}`);
  }
  return chunks.join('\n\n');
}

/**
 * `symphony advise`: standalone same-draft Author <-> Advisor convergence. Requires no ROADMAP.md,
 * no `symphony init`, and no running daemon. Writes `--out` only on mutual SATISFIED of the exact
 * same draft hash; exits 5 (`advise_unconverged`) and leaves `--out` untouched otherwise.
 */
export async function adviseCommand(paths: Paths, config: Config, opts: AdviseCliOptions, log: Logger): Promise<number> {
  if (!opts.input && !opts.query) {
    throw new UsageError('advise: give a markdown file (e.g. symphony advise docs/proposal.md --out docs/final.md) or --query "..."');
  }
  if (opts.input && opts.query) throw new UsageError('advise: give either an input file or --query, not both');
  let inputText = '';
  let inputLabel = '';
  let inputPath: string | undefined;
  if (opts.input) {
    inputPath = resolve(paths.root, opts.input);
    if (!existsSync(inputPath)) throw new UsageError(`advise: input file not found: ${opts.input}`);
    inputText = readFileSync(inputPath, 'utf8');
    inputLabel = rel(paths.root, inputPath);
  } else {
    inputText = opts.query ?? '';
    inputLabel = 'query';
  }
  if(!inputText.trim())throw new UsageError('advise requires a non-empty document or query');
  const context = readContextPaths(paths, opts.context);

  const authorRole = roleOverride(config, opts.authorRole, '--author-role') ?? config.advisor.authorRole;
  const advisorRole = roleOverride(config, opts.advisorRole, '--advisor-role') ?? config.advisor.advisorRole;
  const effectiveConfig: Config = {
    ...config,
    advisor: { ...config.advisor, authorRole, advisorRole },
  };
  assertAuxiliaryReadOnly(effectiveConfig, [authorRole, advisorRole]);

  const transcriptLines: string[] = [`# Symphony advise transcript`, '', `Started: ${nowIso()}`, `Input: ${inputLabel}`, ''];
  let transcriptPath = opts.transcript ? resolve(paths.root, opts.transcript) : undefined;

  function canonical(path:string):string {
    if(!existsSync(path)&&dirname(path)===path)throw new UsageError('Path root does not exist');
    const actual=existsSync(path)?realpathSync(path):resolve(canonical(dirname(path)),basename(path));
    return process.platform==='win32'?actual.toLowerCase():actual;
  }
  function aliases(a:string,b:string) {
    if(canonical(a)===canonical(b))return true;
    if(!existsSync(a)||!existsSync(b))return false;
    const x=statSync(a,{bigint:true}),y=statSync(b,{bigint:true});
    return x.dev===y.dev&&x.ino===y.ino;
  }
  if(transcriptPath&&[inputPath,opts.out&&resolve(paths.root,opts.out)].some(p=>p&&aliases(transcriptPath!,p)))
    throw new UsageError('Transcript must be separate from input and output');

  // Open the datastore lazily; advise works standalone with no roadmap and records its session rows.
  const store = openStore(paths);
  const runId = `advise-${stamp()}-${process.pid}-${randomUUID()}`;
  try {
    store.createRun({ id: runId, taskSet: 'default', pid: process.pid, status: 'running', branch: null });
    const runSession: AdvisorSessionRunner = async (req) => {
      const res = await runAgentSession({
        paths,
        config: effectiveConfig,
        store,
        runId,
        taskSet: 'default',
        taskId: req.taskId ?? 'advise',
        fixtureTaskId: req.taskId ?? 'advise',
        kind: req.kind,
        role: req.role,
        prompt: req.prompt,
        readOnly: true,
        timeoutMin: req.timeoutMin ?? effectiveConfig.advisor.timeoutMin,
        log,
      });
      const text = res.outcome.result.text || res.outcome.allText || '';
      return {
        ok: res.outcome.result.ok,
        fixture:res.provider.name==='fake',
        text,
        costUsd: res.outcome.costUsd,
        ...(res.outcome.result.ok ? {} : { error: res.outcome.result.errorSubtype ?? 'provider session failed' }),
      };
    };

    const result = await runAdviseConvergence({
      config: effectiveConfig,
      runSession,
      advise: {
        inputText,
        inputLabel,
        ...(opts.query ? { query: opts.query } : {}),
        ...(context ? { context } : {}),
        journal:{store,basis:runId},
        maxRounds: opts.maxRounds,
        transcript: (line) => transcriptLines.push(line),
      },
    });

    transcriptLines.push('', `Finished: ${nowIso()}`, `Converged: ${result.converged}`, `Rounds: ${result.rounds}`, `Total cost: $${result.totalCostUsd.toFixed(4)}`, '');
    if (transcriptPath) {
      ensureDir(dirname(transcriptPath));
      atomicWriteSync(transcriptPath, transcriptLines.join('\n'));
    }

    if(result.error){
      store.updateRun(runId,{status:'halted',halt_category:result.haltCategory ?? 'advisor_unavailable',halt_reason:result.error,ended_at:nowIso(),exit_code:3});
      log.warn('advise halted: '+result.error);
      return 3;
    }
    if (result.converged) {
      if (opts.out) {
        const outPath = resolve(paths.root, opts.out);
        ensureDir(dirname(outPath));
        if (inputPath && aliases(outPath,inputPath)) {
          const backup = `${outPath}.bak-${runId}`;
          copyFileSync(outPath, backup);
          log.info(`backed up original to ${rel(paths.root, backup)}`);
        }
        atomicWriteSync(outPath, result.draft);
        log.info(`advise converged in ${result.rounds} round${result.rounds === 1 ? '' : 's'} · wrote ${rel(paths.root, outPath)} · cost $${result.totalCostUsd.toFixed(4)}`);
      } else {
        process.stdout.write(result.draft);
        log.info(`advise converged in ${result.rounds} round${result.rounds === 1 ? '' : 's'} · cost $${result.totalCostUsd.toFixed(4)}`);
      }
      if (transcriptPath) log.info(`transcript: ${rel(paths.root, transcriptPath)}`);
      store.updateRun(runId, { status: 'done', ended_at: nowIso(), exit_code: 0 });
      return 0;
    }

    // Exhausted without same-draft mutual agreement: never touch --out.
    const dir = resolve(paths.runs, runId);
    ensureDir(dir);
    const unresolved = resolve(dir, 'unresolved-draft.md');
    const appendix = [
      '',
      '---',
      '',
      '## Open disagreements (unconverged)',
      '',
      `- Rounds: ${result.rounds} (max ${opts.maxRounds ?? 6})`,
      `- Author status: ${result.authorStatus}`,
      `- Advisor status: ${result.advisorStatus ?? 'not reviewed'}`,
      `- Latest draft sha256: ${result.draftSha256}`,
      `- Open feedback: ${result.feedback || '(none recorded)'}`,
      '',
    ].join('\n');
    atomicWriteSync(unresolved, `${result.draft.trimEnd()}${appendix}`);
    log.warn(`advise did not converge in ${result.rounds} round${result.rounds === 1 ? '' : 's'} (author ${result.authorStatus}, advisor ${result.advisorStatus ?? 'none'}); ${opts.out ? `--out was left untouched; ` : ''}latest draft: ${unresolved}`);
    if (transcriptPath) log.info(`transcript: ${rel(paths.root, transcriptPath)}`);
    store.updateRun(runId, { status: 'halted', halt_category: 'advise_unconverged', halt_reason: result.feedback, ended_at: nowIso(), exit_code: 5 });
    return 5;
  } finally {
    store.close();
  }
}
