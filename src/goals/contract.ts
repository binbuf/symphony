import { requireInputs } from '../media.js';
import { resolveSession } from '../config.js';
import { getProvider } from '../providers/index.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { CliOverrides, Config } from '../config.js';
import { controlJson } from '../control-response.js';
import { acquireDaemonLock, releaseDaemonLock } from '../daemon/lock.js';
import { rel, type Paths } from '../paths.js';
import { adapterBinding, adapters, calibrate, calibrationRoot, type AdapterId } from '../pilot/adapters.js';
import { digest, readRegular } from '../pilot/evidence.js';
import { assertPilotSet, durableDirectory, inspectRepository } from '../pilot/identity.js';
import { pilotChecks, routeChecks } from '../pilot/profile.js';
import { toolchain } from '../pilot/snapshot.js';
import { operatorKeys,verifyOperatorFile } from '../pilot/operator.js';
import { assertPassiveGit,isolationBinding } from '../pilot/windows.js';
import { openStore, type SymphonyStore } from '../store/index.js';
import { UsageError } from '../util.js';
import { buildDesignManifest } from './design.js';
import { GLOBAL_ACCEPTANCE_SCOPE_ID, loadGoalsDoc } from './parser.js';

const text = z.string().trim().min(1).max(4000);
const key = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,99}$/);
const schema = z.object({
  version:z.literal(1), goalsSha256:z.string().regex(/^[a-f0-9]{64}$/),
  scenarios:z.array(z.object({
    scopeId:key, scenarioId:key, source:text, actor:text, setup:text, action:text,
    example:text, expected:text, nearMiss:text, platforms:z.array(text).min(1),
    evidence:text, owner:text, criterionIds:z.array(key), checkId:key,
  }).strict()).max(100),
  ambiguities:z.array(text), nonGoals:z.array(text),
}).strict();

function requireContract(value:unknown,message:string):asserts value {
  if(!value) throw new UsageError('Contract '+message,4);
}
export const companionPath = (paths:Paths)=>join(dirname(paths.goals),'GOALS.contract.json');

export function loadContract(paths:Paths,config:Config){
  const goals = loadGoalsDoc(paths.goals,{maxBytes:config.goals.maxGoalsBytes});
  requireContract(!goals.errors.length,goals.errors.join(', '));
  const name = rel(paths.root,companionPath(paths));
  requireContract(existsSync(companionPath(paths)),'missing '+name);
  const raw = readRegular(paths.root,name,512*1024);
  const parsed = schema.safeParse(raw.toString().trim().startsWith('{')?controlJson(raw.toString()):undefined);
  requireContract(parsed.success,'invalid version 1 JSON, duplicate key or malformed scenario');
  const contract = parsed.data;
  if(contract.scenarios.some(s=>s.checkId==='ui.confirmation')){
    requireContract(config.execution.profile==='trusted_local','browser requires the trusted local profile');
    const required=config.goals.artPass.requiredModalities ?? [];
    requireContract(['image','audio','video'].every(m=>required.some(k=>k===m)),
      'confirmation requires image, audio and video inspection');
  }
  if(config.goals.artPass.requiredModalities?.length)
    requireContract(contract.scenarios.some(s=>s.checkId==='ui.confirmation'),'no ratified media capture profile');
  requireContract(contract.goalsSha256===goals.sha256,'stale GOALS.md digest');
  requireContract(!contract.ambiguities.length,'contains unresolved ambiguities');
  const scopes = goals.goals.map(g=>({id:g.id,required:g.priority==='must',synthetic:g.syntheticId,
    body:g.title+'\n'+g.description,criteria:g.acceptance?.criteria ?? []}));
  if(goals.stopCriteria.trim() || goals.globalAcceptance) scopes.push({id:GLOBAL_ACCEPTANCE_SCOPE_ID,
    required:true,synthetic:false,body:goals.stopCriteria,criteria:goals.globalAcceptance?.criteria ?? []});
  const mapped = new Set<string>();
  const ids = new Set<AdapterId>();
  for(const s of contract.scenarios){
    const k = s.scopeId+'/'+s.scenarioId;
    requireContract(!mapped.has(k),'duplicate scenario '+k);
    mapped.add(k);
    const scope = scopes.find(v=>v.id===s.scopeId);
    requireContract(scope && !scope.synthetic,'unknown or synthetic scope '+s.scopeId);
    requireContract(scope.body.includes(s.source),'stale source for '+k);
    requireContract(s.platforms.length===1 && s.platforms[0]===process.platform,'unsupported or skipped platform for '+k);
    requireContract(new Set(s.criterionIds).size===s.criterionIds.length,'duplicate criterion in '+k);
    const criteria = s.criterionIds.map(id=>{
      const c = scope.criteria.find(v=>v.id===id);
      requireContract(c,'unknown criterion '+id);
      return c;
    });
    if(criteria.some(c=>c.blocking && c.gates.some(g=>g.kind==='human')) || ['human','ui.confirmation'].includes(s.checkId))
      requireContract(scope.required,'human inspection requires a must goal or global acceptance for '+k);
    if(s.checkId==='human' || s.checkId==='ui.confirmation'){
      requireContract(criteria.some(c=>c.blocking && c.gates.some(g=>g.kind==='human' && g.approver===s.owner)),
        'requires a matching named human gate for '+k);
    }
    if(s.checkId!=='human'){
      requireContract(Object.hasOwn(adapters,s.checkId),'unsupported registry check '+s.checkId);
      ids.add(s.checkId as AdapterId);
    }
  }
  for(const scope of scopes){
    const matches = contract.scenarios.filter(s=>s.scopeId===scope.id);
    if(scope.required) requireContract(matches.length,'uncovered scope '+scope.id);
    for(const c of scope.criteria.filter(c=>c.blocking)){
      if(!scope.required && !matches.length) continue;
      const covering = matches.filter(s=>s.criterionIds.includes(c.id));
      requireContract(covering.length,'unmapped blocking criterion '+scope.id+'/'+c.id);
      for(const h of c.gates.filter(g=>g.kind==='human')) {
        requireContract(h.approver && covering.some(s=>s.owner===h.approver),
          'human gate must name a matching owner '+scope.id+'/'+c.id);
      }
      if(c.gates.some(g=>g.kind!=='human')) requireContract(covering.some(s=>s.checkId!=='human'),
        'objective criterion lacks a calibrated check '+c.id);
    }
  }
  requireContract(ids.size && contract.scenarios.some(s=>s.checkId!=='human' &&
    scopes.some(scope=>scope.required && scope.id===s.scopeId)),'uncovered deterministic behavior');
  const references = scopes.flatMap(s=>s.criteria.flatMap(c=>c.gates.flatMap(g=>g.baseline?[g.baseline]:[])));
  const obligations=scopes.filter(s=>s.required).map(s=>({id:s.id,criteria:s.criteria.filter(c=>c.blocking)}));
  return {...contract,obligations,companion:digest(raw),ids:[...ids].sort(),references:[...new Set(references)].sort()};
}

export function canonical(value:unknown):string {
  return JSON.stringify(value,(_key,v)=>v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
}

export interface ContractRequest {
  principal?:string; decisionFile?:string;
  paths:Paths; config:Config; cli:CliOverrides; taskSet:string; configPath?:string;
}

function manifest(req:ContractRequest,store:SymphonyStore) {
  const {paths,config,cli,taskSet} = req;
  const managed = store.db.prepare('SELECT worktree_path FROM workspaces').all().map(r=>String(r.worktree_path));
  const repo = inspectRepository(paths,managed);
  const contract = loadContract(paths,config);
  const goals = loadGoalsDoc(paths.goals,{maxBytes:config.goals.maxGoalsBytes});
  const design = buildDesignManifest(paths,config,goals);
  const routes = routeChecks(paths,config,cli);
  requireContract(!routes.some(r=>r.level==='fail'),'invalid provider route');
  if(config.goals.artPass.requiredModalities?.length){
    const reviewer=resolveSession(config,{role:config.goals.artPass.role,cli}).spec;
    const artist=resolveSession(config,{assignedRole:'art',cli}).spec;
    requireInputs(getProvider(reviewer.providerName),reviewer.model,config.goals.artPass.requiredModalities,true);
    requireContract(reviewer.providerName!==artist.providerName||reviewer.model!==artist.model,'independent reviewer required');
    requireContract(!config.goals.artPass.requiredModalities.includes('pdf'),'no PDF capture in confirmation profile');
  }
  const checks = contract.ids.map(adapterBinding);
  const files = [...new Set([rel(paths.root,paths.goals),rel(paths.root,companionPath(paths)),
    ...design.entries.map(e=>e.relPath), ...contract.references])].sort();
  const blobs = files.map(name=>({name,bytes:readRegular(paths.root,name)}));
  const workspace = store.getWorkspace(taskSet);
  if(config.execution.profile==='windows_appcontainer'){
    assertPassiveGit(paths.root);
    const {keys}=operatorKeys(paths);
    for(const s of contract.scenarios) requireContract(Object.hasOwn(keys,s.owner),'unregistered owner '+s.owner);
  }
  const binding = {version:1,taskSet,repo:repo.repoHash,owner:repo.ownerRoot,root:repo.workspacesDir,
    ...(config.execution.profile==='windows_appcontainer'?{isolation:isolationBinding(),keys:operatorKeys(paths).hash}:{}),
    base:workspace?.base_sha ?? repo.baseSha,goals:rel(paths.root,paths.goals),design:design.sha256,
    files:blobs.map(b=>({name:b.name,sha:digest(b.bytes)})),checks,
    policy:digest(canonical({config,cli,env:['ROLE','PROVIDER','MODEL','MODEL_PROVIDER','VARIANT'].map(k=>process.env['SYMPHONY_'+k])})),
    configFile:req.configPath?digest(readFileSync(req.configPath)):null,
    routes,limits:config.limits,toolchain:toolchain(),environment:config.execution.profile==='windows_appcontainer'?'appcontainer-v1':'private-node-v1',evaluator:'git-blobs-v1'};
  return {contract,repo,binding,blobs};
}

function frozen(dir:string,blobs:{name:string;bytes:Buffer}[],create:boolean){
  durableDirectory(dir);
  if(create) mkdirSync(dir,{recursive:true});
  for(const {bytes} of blobs){
    const sha = digest(bytes);
    const target = join(dir,sha);
    if(create && !existsSync(target)) writeFileSync(target,bytes,{flag:'wx',mode:0o600});
    requireContract(digest(readRegular(dir,sha))===sha,'frozen input drift');
  }
}

export function checkedContract(req:ContractRequest,store:SymphonyStore,hash:string,ratified=true) {
  const row = store.db.prepare('SELECT manifest FROM pilot_contracts WHERE task_set=? AND digest=?').get(req.taskSet,hash);
  requireContract(row && digest(String(row.manifest))===hash,'stale or unknown digest');
  const current = manifest(req,store);
  const saved = JSON.parse(String(row.manifest));
  requireContract(canonical(current.binding)===canonical(saved.binding),'stale digest, inputs or policy changed');
  frozen(join(current.repo.repositoryDir,'contracts',hash),current.blobs,false);
  if(ratified) requireContract(store.db.prepare('SELECT 1 FROM pilot_ratifications WHERE task_set=? AND digest=?').get(req.taskSet,hash),
    'requires owner ratification');
  return current.contract;
}

export async function contractCommand(req:ContractRequest,action:string,hash:string|undefined,print:(s:string)=>void){
  const {paths,config,taskSet,cli} = req;
  assertPilotSet(taskSet);
  requireContract(config.execution.profile !== 'standard','requires trusted_local');
  requireContract(action==='check'?!hash:action==='ratify' && /^[0-9a-f]{64}$/.test(hash ?? ''),'use check or ratify --digest <digest>');
  const errors = pilotChecks(paths,config,'goals',taskSet,cli).filter(c=>c.level==='fail');
  requireContract(!errors.length,errors.map(e=>e.detail).join(', '));
  loadContract(paths,config);
  const runId = randomUUID();
  acquireDaemonLock(paths,{pid:process.pid,runId,taskSet});
  try {
    const store=openStore(paths);
    try {
      requireContract(!store.getWorkspace(taskSet),'workspace already active');
      if(action==='ratify'){
        store.transaction(()=>{
          checkedContract(req,store,hash!,false);
          if(config.execution.profile==='windows_appcontainer'){
            const repo=inspectRepository(paths,store.db.prepare('SELECT worktree_path FROM workspaces').all().map(r=>String(r.worktree_path)));
            verifyOperatorFile(paths,store,{repo:repo.repoHash,taskSet,purpose:'ratify',workspace:'unbound',
              scope:'contract',criterion:'v1',digest:hash!,principal:req.principal ?? ''},hash!,req.decisionFile);
          }
          store.db.prepare('INSERT OR IGNORE INTO pilot_ratifications(digest,task_set,ratified_at) VALUES(?,?,?)')
            .run(hash!,taskSet,new Date().toISOString());
        });
        print('Ratified '+taskSet+' '+hash+'. Product approval and release remain separate.');
        return 0;
      }
      const m = manifest(req,store);
      const root = calibrationRoot(m.repo.repositoryDir);
      const controls = [];
      for(const id of m.contract.ids) controls.push(await calibrate(root,id,config.execution.profile==='windows_appcontainer'));
      const body = canonical({binding:m.binding,controls});
      const revision = digest(body);
      frozen(join(m.repo.repositoryDir,'contracts',revision),m.blobs,true);
      store.transaction(()=>{
        requireContract(canonical(manifest(req,store).binding)===canonical(m.binding),'stale during calibration');
        store.db.prepare('INSERT OR IGNORE INTO pilot_contracts(digest,task_set,manifest,checked_at) VALUES(?,?,?,?)')
          .run(revision,taskSet,body,new Date().toISOString());
      });
      print(readFileSync(paths.goals,'utf8'));
      for(const s of m.contract.scenarios) print([s.scopeId,s.scenarioId,s.source,s.checkId,s.example,s.expected,s.owner].join(' | '));
      for(const c of controls) print(c.id+' controls '+c.positive.output+' / '+c.negative.output);
      for(const r of m.binding.routes) print(r.detail);
      print('Non-goals '+JSON.stringify(m.contract.nonGoals)+'\nLimits '+JSON.stringify(m.binding.limits));
      print('Private worktree only. Review omissions and non-goals before authorizing. No integration or release.');
      print('Repository '+m.repo.repoHash);
      print('Checked digest '+revision);
      return 0;
    } finally {store.close();}
  } finally {releaseDaemonLock(paths,runId);}
}
