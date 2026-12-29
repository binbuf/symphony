import { liveProgress, checkName } from '../monitors/live-progress.js';
import { execFileSync } from 'node:child_process';
import { checkInterruption, OperatorStop } from '../quit.js';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { commitTreeRevision, git, worktreeRevision } from '../git.js';
import type { Paths } from '../paths.js';
import { runVerify, type VerifyResult } from '../verify.js';
import type { PilotWorkspace } from './workspace.js';
import { childEnvironment } from './environment.js';
import { adapterCommand } from './adapters.js';
import { runJourney } from '../journey.js';
import { isolatedCheck } from './isolated-check.js';
import { admitFile, digest, localFile, readBlob, readRegular, saveBlob } from './evidence.js';

export interface CheckScope {
  exclude: string[];
  scenario: string;
  criterion: string;
  expectedTree?: string;
  inputs?: Record<string,string>;
  outputs?: string[];
  optionalOutputs?: string[];
  visual?: { threshold:string; compare:boolean };
  beforeReceipt?: () => void;
  signal?: AbortSignal;
}

// A clean committed product has immutable input trees. Check the entire private
// checkout on every reuse. A staged, unstaged or untracked change disables reuse.
const cleanTrees = new WeakMap<PilotWorkspace,{key:string;assessment:string;candidate:string}>();
function cleanKey(w:PilotWorkspace,exclude:string[]){
  const row=w.row;
  if(!row.current_sha || row.pending_commit) return;
  const status=git(w.paths.root,['--no-optional-locks','status','--porcelain=v1','-z','--no-renames','--untracked-files=all']);
  if(status.code || status.stdout.split('\0').some(line=>{
    const name=line.slice(3);
    return name && !name.startsWith('.symphony/') && name!=='.stop' &&
      !w.protectedPaths.some(p=>name===p || name.startsWith(p+'/'));
  })) return;
  return JSON.stringify([row.current_sha,exclude,w.protectedPaths]);
}
export function trees(w:PilotWorkspace,exclude:string[]) {
  const key=cleanKey(w,exclude);
  const prior=cleanTrees.get(w);
  if(key && prior?.key===key) return {assessment:prior.assessment,candidate:prior.candidate};
  const assessment = worktreeRevision(w.paths.root,exclude)?.tree;
  const candidate = commitTreeRevision(w.paths.root,w.protectedPaths)?.tree;
  if (!assessment || !candidate) throw new Error('Cannot identify check candidate');
  if(key && cleanKey(w,exclude)===key && git(w.paths.root,['rev-parse','HEAD^{tree}']).stdout===candidate)
    cleanTrees.set(w,{key,assessment,candidate});
  return {assessment,candidate};
}

export function toolchain() {
  return digest(JSON.stringify([process.platform,process.arch,process.version,digest(readFileSync(process.execPath))]));
}

function pin(w:PilotWorkspace,tree:string) {
  const ref = 'refs/symphony/pilots/'+w.row.id+'/checks/'+tree;
  const root = w.paths.root;
  if (git(root,['update-ref',ref,tree,'0'.repeat(tree.length)]).code &&
      git(root,['rev-parse','--verify',ref]).stdout!==tree) throw new Error('Cannot pin check tree');
}

function materialize(root:string,tree:string,dir:string) {
  const listing = git(root,['ls-tree','-rz',tree]);
  if (listing.code) throw new Error('Cannot list assessment tree');
  const files = listing.stdout.split('\0').filter(Boolean).map(line=>{
    const match = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/.exec(line);
    if (!match || line.includes('\ufffd')) throw new Error('Unsupported assessment entry');
    const [,mode,sha,name] = match;
    return {mode,sha,name};
  });
  // Read Git bytes directly. Checkout filters and autocrlf must not alter checks.
  const blobs = execFileSync('git',['-C',root,'cat-file','--batch'],{
    input:files.map(f=>f.sha+'\n').join(''),maxBuffer:128*1024*1024,timeout:30000,windowsHide:true,
  });
  let at = 0;
  const manifest = files.map(({mode,sha,name})=>{
    const end = blobs.indexOf(10,at);
    const [id,type,len] = blobs.subarray(at,end).toString().split(' ');
    const size = Number(len);
    if (end<0 || id!==sha || type!=='blob' || !Number.isSafeInteger(size) || size<0 || size>32*1024*1024)
      throw new Error('Missing or oversized blob: '+name);
    const data = blobs.subarray(end+1,end+1+size);
    at = end+size+2;
    if (data.length!==size || blobs[at-1]!==10) throw new Error('Incomplete assessment tree');
    const file = localFile(dir,name);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,data,{flag:'wx'});
    if (process.platform!=='win32') chmodSync(file,mode==='100755'?0o755:0o644);
    return {name,mode,size,hash:digest(data)};
  });
  if (at!==blobs.length) throw new Error('Unexpected assessment data');
  return () => {
    for(const {name,mode,size,hash} of manifest){
      const file = localFile(dir,name);
      const st = lstatSync(file);
      if(!st.isFile() || st.nlink!==1 || st.size!==size || digest(readFileSync(file))!==hash ||
        (process.platform!=='win32' && Boolean(st.mode & 0o111)!==(mode==='100755')))
        throw new Error('Changed assessment manifest: '+name);
    }
  };
}

function identity(w:PilotWorkspace) {
  const row = w.row;
  return {workspace:row.id,set:row.task_set,base:row.base_sha,requirements:digest(row.projection_json!),
    contract:row.contract_revision,toolchain:toolchain(),environment:w.isolated?'appcontainer-v1':'private-node-v1',evaluator:'git-blobs-v1'};
}

export function verifyAttempt(w:PilotWorkspace,id:string) {
  return verifyAttempts(w,[id]);
}

export function verifyAttempts(w:PilotWorkspace,ids:string[]) {
  try {
    w.assertCurrent();
    const current = JSON.stringify(identity(w));
    const cache = new Map<string,string>();
    for (const id of ids) {
    const row = w.store.db.prepare("SELECT binding,receipt FROM pilot_attempts WHERE workspace_id=? AND id=? AND status='passed'").get(w.row.id,id);
    if (!row) return false;
    const binding = JSON.parse(String(row.binding));
    const receipt = JSON.parse(String(row.receipt));
    const key = JSON.stringify(binding.exclude);
    if (!cache.has(key)) cache.set(key,JSON.stringify(trees(w,binding.exclude)));
    if (current!==JSON.stringify(binding.identity) ||
        cache.get(key)!==JSON.stringify(binding.trees) ||
        receipt.binding!==digest(String(row.binding)) || !receipt.artifacts.log) return false;
    for(const hash of [...Object.values<string>(binding.inputs ?? {}),...Object.values<string>(receipt.artifacts)]) readBlob(w,hash);
    }
    return ids.length>0;
  } catch { return false; }
}

export async function runCheck(paths:Paths,command:string,timeoutMs:number,scope:CheckScope,
    extraEnv?:Record<string,string>):Promise<VerifyResult> {
  checkInterruption(scope.signal);
  const check = liveProgress.get(paths)?.begin('Verifying ' + checkName(command), timeoutMs, scope.scenario);
  let result: VerifyResult;
  try {
    result = paths.pilot
      ? await pilotCheck(paths,command,timeoutMs,scope,extraEnv)
      : await runVerify(paths.root,command,timeoutMs,extraEnv,{signal:scope.signal,onOutput:check?.chunk,onSpawn:check?.spawn});
    check?.end(result.ok ? 'passed' : result.code === null ? 'interrupted or timed out' : 'failed (exit ' + result.code + ')', !result.ok);
  } finally { check?.end('interrupted', true); }
  // Close any pilot attempt before unwinding out of the verification loop.
  if (scope.signal?.reason instanceof OperatorStop && result.shutdownError)
    throw new Error('Cannot confirm check shutdown: ' + result.shutdownError);
  checkInterruption(scope.signal);
  return result;
}

async function pilotCheck(paths:Paths,command:string,timeoutMs:number,scope:CheckScope,
    extraEnv?:Record<string,string>):Promise<VerifyResult> {
  const w = paths.pilot!;
  const id = randomUUID();
  const db = w.store.db;
  let started = false;
  let shutdownError:string|undefined;
  try {
    w.assertCurrent();
    if (paths.root!==w.paths.root || !w.budget) throw new Error('Missing bound check workspace');
    w.authorized?.();
    if (extraEnv) throw new Error('Unexpected check environment');
    const budget = w.budget;
    if(db.prepare("SELECT 1 FROM pilot_attempts WHERE workspace_id=? AND status='running'").get(w.row.id))
      throw new Error('Await confirmed shutdown of outstanding check');
    budget.deadline(timeoutMs);
    const revision = trees(w,scope.exclude);
    if(scope.expectedTree && revision.assessment!==scope.expectedTree) throw new Error('Stale check candidate');
    pin(w,revision.assessment);
    pin(w,revision.candidate);
    const context = identity(w);
    const binding = JSON.stringify({identity:context,trees:revision,exclude:scope.exclude,
      scenario:scope.scenario,criterion:scope.criterion,command,timeoutMs,
      inputs:scope.inputs,outputs:scope.outputs,optionalOutputs:scope.optionalOutputs,visual:scope.visual});
    db.prepare("INSERT INTO pilot_attempts(id,workspace_id,run_id,scenario,criterion,status,binding,created_at) VALUES(?,?,?,?,?,'running',?,?)")
      .run(id,w.row.id,budget.runId,scope.scenario,scope.criterion,binding,new Date().toISOString());
    started = true;
    const home = join(w.layout.checks,id);
    const env = childEnvironment(home);
    const product = join(home,'product');
    const output = join(home,'out');
    mkdirSync(product);
    mkdirSync(output);
    const validate = materialize(paths.root,revision.assessment,product);
    for(const [name,hash] of Object.entries(scope.inputs ?? {})){
      const file = localFile(output,name);
      mkdirSync(dirname(file),{recursive:true});
      writeFileSync(file,readBlob(w,hash),{flag:'wx'});
    }
    if(scope.visual){
      const vars:Record<string,string> = {actual:join(output,'actual.png'),baseline:join(output,'baseline.png'),
        diff:join(output,'diff.png'),threshold:scope.visual.threshold,artifactDir:output};
      command = command.replace(/\{(actual|baseline|diff|threshold|artifactDir)\}/g,(_,key:string)=>vars[key]);
      Object.assign(env,{SYMPHONY_VISUAL_ACTUAL:vars.actual,SYMPHONY_VISUAL_BASELINE:vars.baseline,
        SYMPHONY_VISUAL_DIFF:vars.diff,SYMPHONY_VISUAL_THRESHOLD:vars.threshold,SYMPHONY_VISUAL_ARTIFACT_DIR:output});
    }
    env.SYMPHONY_OUTPUT_DIR = output;
    // Controller adapters never use the shell. Keep cmd from looking up tools in the product for custom checks.
    env.NoDefaultCurrentDirectoryInExePath='1';
    validate();
    const onSpawn=(pid:number)=>{db.prepare('UPDATE pilot_attempts SET pid=? WHERE id=?').run(pid,id);};
    if(w.isolated && scope.visual) throw new Error('Visual inspection is unavailable in this isolated runtime');
    if(w.isolated && scope.criterion==='ui.confirmation')throw new Error('Browser unavailable in isolated runtime');
    const result=command===adapterCommand && scope.criterion==='ui.confirmation' && /\/(public|holdout)$/.test(scope.scenario)
      ? await runJourney(product,output,budget.deadline(timeoutMs),scope.scenario.endsWith('/holdout'),onSpawn,scope.signal)
      : w.isolated
      ? await isolatedCheck({home,product,output,command,criterion:scope.criterion,
          timeoutMs:budget.deadline(timeoutMs),signal:scope.signal,onSpawn})
      : await runVerify(product,command===adapterCommand?[join(output,'oracle.cjs')]:command,budget.deadline(timeoutMs),undefined,{replacementEnv:env,signal:scope.signal,onSpawn});
    shutdownError = result.shutdownError;
    if(shutdownError) throw new Error('Cannot confirm check shutdown: '+shutdownError);
    budget.heartbeat();
    validate();
    for(const [name,hash] of Object.entries(scope.inputs ?? {})){
      if(digest(readRegular(output,name))!==hash) throw new Error('Changed evaluator manifest');
      readBlob(w,hash);
    }
    const artifacts:Record<string,string> = {log:saveBlob(w,Buffer.from(result.output || '(no output)'))};
    if(result.code!==null) for(const name of scope.outputs ?? []) artifacts[name] = admitFile(w,output,name);
    if(result.code!==null) for(const name of scope.optionalOutputs ?? []) {
      if(lstatSync(localFile(output,name),{throwIfNoEntry:false})) artifacts[name] = admitFile(w,output,name);
    }
    scope.beforeReceipt?.();
    w.assertCurrent();
    if(JSON.stringify(identity(w))!==JSON.stringify(context) ||
       JSON.stringify(trees(w,scope.exclude))!==JSON.stringify(revision)) throw new Error('Candidate or toolchain drift');
    for(const sha of Object.values(artifacts)) readBlob(w,sha);
    const infrastructure = result.code===null || [126,127,9009].includes(result.code) ||
      /(?:is not recognized as an internal or external command|Cannot find module|command not found)/i.test(result.output);
    const status = infrastructure?'inconclusive':result.ok?'passed':'failed';
    const receipt = JSON.stringify({binding:digest(binding),artifacts,exit:result.code});
    db.prepare('UPDATE pilot_attempts SET status=?,receipt=?,pid=NULL WHERE id=?').run(status,receipt,id);
    return {...result,ok:status==='passed',code:infrastructure?null:result.code,attempt:id,artifacts};
  } catch (e) {
    const output = 'Check inconclusive: '+(e as Error).message;
    if(started && !shutdownError) db.prepare("UPDATE pilot_attempts SET status='inconclusive',receipt=?,pid=NULL WHERE id=?")
      .run(JSON.stringify({output}),id);
    return {ok:false,code:null,output,shutdownError};
  }
}
