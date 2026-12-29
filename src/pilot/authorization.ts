import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { loadConfig, type CliOverrides, type Config } from '../config.js';
import { acquireDaemonLock,releaseDaemonLock } from '../daemon/lock.js';
import { checkedContract, type ContractRequest } from '../goals/contract.js';
import { resolveExecutionMode } from '../goals/index.js';
import type { Paths } from '../paths.js';
import { openStore,type SymphonyStore } from '../store/index.js';
import { UsageError } from '../util.js';
import { assertPilotSet } from './identity.js';
import { PILOT_NOTICE,routeChecks } from './profile.js';
import { preparePilotWorkspace,recoverPilotWorkspace,type PilotWorkspace } from './workspace.js';

export interface PilotOptions {paths:Paths;config:Config;cli?:CliOverrides;taskSet?:string}

function request(opts:PilotOptions):ContractRequest {
  const {paths,config,cli={},taskSet=''}=opts;
  assertPilotSet(taskSet);
  if(config.execution.profile === 'standard' || resolveExecutionMode(paths,config,opts)!=='goals' ||
     cli.baseline!==undefined || cli.replan || config.slack.enabled) throw new UsageError('Invalid pilot mode, baseline, replan or Slack setting',4);
  const routes=routeChecks(paths,config,cli);
  if(routes.some(r=>r.level==='fail'||(r.name==='route'&&!r.detail.includes('→ fake '))))
    throw new UsageError('Only isolated fake routes are available for this local pilot',4);
  return {paths,config,cli,taskSet,configPath:loadConfig(paths,cli).configPath};
}

export function requireRegistry(paths:Paths){
  if(!existsSync(paths.db)) throw new UsageError(PILOT_NOTICE,4);
}

function authority(opts:PilotOptions,store:SymphonyStore){
  const req=request(opts);
  const existing=store.getWorkspace(req.taskSet);
  const row=store.db.prepare('SELECT digest FROM pilot_ratifications WHERE task_set=? ORDER BY rowid DESC LIMIT 1').get(req.taskSet);
  if(!row || (existing?.contract_revision && existing.contract_revision!==row.digest))
    throw new UsageError('Missing or changed ratification for '+req.taskSet,4);
  const hash=String(row.digest);
  const authorized=()=>checkedContract(req,store,hash);
  authorized();
  return {req,existing,hash,authorized};
}

export function pilotPreflight(opts:PilotOptions) {
  requireRegistry(opts.paths);
  const store=openStore(opts.paths);
  try { authority(opts,store); } finally {store.close();}
}

export function activateWorkspace(opts:PilotOptions,store:SymphonyStore){
  const {req,hash,authorized}=authority(opts,store);
  const w=preparePilotWorkspace({...req,store});
  store.transaction(()=>{
    authorized();
    store.db.prepare('UPDATE workspaces SET contract_revision=? WHERE id=? AND contract_revision IS NULL').run(hash,w.row.id);
    if(w.row.contract_revision!==hash) throw new UsageError('Workspace contract mismatch',4);
  });
  w.authorized=authorized;
  w.isolated=req.config.execution.profile==='windows_appcontainer';
  return w;
}

export function withPilot<T>(opts:PilotOptions,fn:(w:PilotWorkspace)=>T) {
  requireRegistry(opts.paths);
  const runId=randomUUID();
  acquireDaemonLock(opts.paths,{pid:process.pid,runId,taskSet:opts.taskSet ?? ''});
  try {
    const store=openStore(opts.paths);
    try{
      const {existing,authorized,req}=authority(opts,store);
      if(!existing?.contract_revision) throw new UsageError('No active pilot workspace for '+req.taskSet,4);
      const w=recoverPilotWorkspace(opts.paths,store,req.taskSet,existing.id);
      w.authorized=authorized;
      w.isolated=req.config.execution.profile==='windows_appcontainer';
      return fn(w);
    } finally {store.close();}
  } finally {releaseDaemonLock(opts.paths,runId);}
}
