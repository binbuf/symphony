import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { journeyBinding,runJourney,sampleApp } from '../journey.js';
import { runVerify } from '../verify.js';
import { childEnvironment } from './environment.js';
import { digest } from './evidence.js';
import { durableDirectory } from './identity.js';

export const adapters = {
  'ui.confirmation':{good:'saved once with timed cue',bad:'failure cue',mutant:'false success'},
  'csv.import-once': { good:'12/12/123750', bad:'24/12/247500', mutant:'duplicates' },
  'csv.invalid-row': { good:'4/unchanged', bad:'4/changed', mutant:'partial' },
  'csv.retain-data': { good:'12/12/123750', bad:'0/0/0', mutant:'volatile' },
  'greet.result': { good:'42', bad:'0', mutant:'stub' },
} as const;
export type AdapterId = keyof typeof adapters;
type Outcome = { code:number|null;output:string };

export function matchesControl(id:AdapterId,result:Outcome,negative=false) {
  const expected = negative ? adapters[id].bad : adapters[id].good;
  return result.code===(negative?7:0) && result.output===JSON.stringify({assertion:id,observed:expected});
}
export function sensitive(id:AdapterId,good:Outcome,bad:Outcome) {
  return matchesControl(id,good) && matchesControl(id,bad,true);
}

// These small programs are controller fixtures. The companion can select a key,
// never override the source, entry point, exit status or expected observation.
const importer = String.raw`
const fs = require('node:fs');
const [input,state] = process.argv.slice(2);
const rows = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state)) : [];
if(input==='--list'){console.log(JSON.stringify(rows));process.exit(0)}
const lines = fs.readFileSync(input,'utf8').trim().split(/\r?\n/);
for(let i=1;i<lines.length;i++){
  const [id,cents] = lines[i].split(',').map(s=>s.replace(/^"|"$/g,''));
  if(!id || !/^\d+$/.test(cents)){
    if(mutant==='partial')fs.writeFileSync(state,JSON.stringify(rows));
    console.log(JSON.stringify({line:i+1}));process.exit(4)
  }
  if(mutant==='duplicates' || !rows.some(r=>r.id===id)) rows.push({id,cents:Number(cents)});
}
if(mutant!=='volatile')fs.writeFileSync(state,JSON.stringify(rows));
`;

export function controlSource(id:AdapterId,negative=false) {
  if(id==='ui.confirmation')return sampleApp(negative);
  if(id==='greet.result') return 'exports.greet=()=>'+(negative?'0':'42');
  return 'const mutant='+JSON.stringify(negative?adapters[id].mutant:'none')+';\n'+importer;
}

const runner = String.raw`
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const state = path.join(__dirname,'state.json');
const input = path.join(__dirname,'input.csv');
function observe(value,pass){
  console.log(JSON.stringify({assertion,observed:value}));
  process.exit(pass?0:7);
}
function invoke(args,code=0){
  const r=spawnSync(process.execPath,args,{encoding:'utf8',timeout:4000,maxBuffer:65536,windowsHide:true});
  if(r.status!==code || r.error) process.exit(8);
  return r.stdout.trim();
}
if(assertion==='greet.result'){
  const value=invoke(['-e','console.log(JSON.stringify(require("./greet.cjs").greet()))']);
  observe(value,value==='42');
}
const expected = JSON.parse(fs.readFileSync(path.join(__dirname,'case.json'),'utf8'));
const rows = expected.rows;
function data(list){
  fs.writeFileSync(input,'id,cents\n'+list.map(r=>r.join(',')).join('\n')+'\n');
}
function reopen(){
  const out=JSON.parse(invoke(['import.cjs','--list',state]));
  if(!Array.isArray(out) || out.some(r=>typeof r.id!=='string'||!Number.isSafeInteger(r.cents))) process.exit(8);
  return out;
}
const report = list=>[list.length,new Set(list.map(r=>r.id)).size,list.reduce((n,r)=>n+r.cents,0)].join('/');
const exact = list=>list.length===12 && rows.every(([id,cents])=>list.some(r=>r.id===id.replace(/"/g,'') && r.cents===Number(cents.replace(/"/g,''))));
data(rows);
invoke(['import.cjs',input,state]);
invoke(['import.cjs',input,state]);
const saved=reopen();
if(assertion==='csv.import-once') observe(report(saved),exact(saved));
if(assertion==='csv.invalid-row' && !exact(saved)) process.exit(8);
const before=fs.existsSync(state)?fs.readFileSync(state).toString('base64'):'';
data([['new-a',1],['new-b',2],['bad','invalid']]);
const line=JSON.parse(invoke(['import.cjs',input,state],4)).line;
const after=fs.existsSync(state)?fs.readFileSync(state).toString('base64'):'';
const final=reopen();
if(assertion==='csv.invalid-row'){
  const unchanged=before===after && JSON.stringify(saved)===JSON.stringify(final);
  observe(line+'/'+(unchanged?'unchanged':'changed'),line===4 && unchanged);
}
observe(report(final),line===4 && exact(final));
`;

export function adapterInputs(id:AdapterId,hidden:boolean):Record<string,string> {
  if(id==='ui.confirmation')return {'view.json':JSON.stringify({hidden})};
  const rows = Array.from({length:12},(_,i)=>{
    const key = (hidden?'HOLDOUT-':'public-')+String(i+1);
    const cents = String(10000+ (i===11?3750:0) + (hidden ? i===0?150:i===1?-150:0 : 0));
    return hidden ? ['"'+key+'"','"'+cents+'"'] : [key,cents];
  });
  return {'oracle.cjs':'const assertion='+JSON.stringify(id)+';\n'+runner,
    'case.json':JSON.stringify({rows:hidden?rows.reverse():rows})};
}
export const adapterCommand = 'node -e "require(require(\'path\').join(process.env.SYMPHONY_OUTPUT_DIR,\'oracle.cjs\'))"';

export function adapterBinding(id:AdapterId){
  return {id,version:1,command:adapterCommand,...(id==='ui.confirmation'?{runtime:journeyBinding()}:{}),
    controls:[false,true].map(n=>digest(controlSource(id,n))),
    inputs:[false,true].map(hidden=>digest(JSON.stringify(adapterInputs(id,hidden)))),...adapters[id]};
}

export async function calibrate(root:string,id:AdapterId,isolated=false) {
  const results:Outcome[]=[];
  for(const negative of [false,true]){
    const dir=join(root,randomUUID());
    const env=childEnvironment(dir);
    const product=join(dir,'product');
    const out=join(dir,'out');
    mkdirSync(product);
    mkdirSync(out);
    const control=join(product,id==='ui.confirmation'?'confirmation.html':id==='greet.result'?'greet.cjs':'import.cjs');
    const inputs = new Map([[control,controlSource(id,negative)],
      ...Object.entries(adapterInputs(id,false)).map(([key,v]):[string,string]=>[join(out,key),v])]);
    for(const [file,text] of inputs) writeFileSync(file,text,{flag:'wx'});
    env.SYMPHONY_OUTPUT_DIR=out;
    if(id==='ui.confirmation' && isolated)throw new Error('Browser unavailable in isolated runtime');
    const result = id==='ui.confirmation'?await runJourney(product,out,45000,false):isolated
      ? await (await import('./isolated-check.js')).isolatedCheck({home:dir,product,output:out,command:adapterCommand,
          criterion:id,timeoutMs:15000,onSpawn:()=>{}})
      : await runVerify(product,[join(out,'oracle.cjs')],15000,undefined,{replacementEnv:env});
    for(const [file,text] of inputs) if(readFileSync(file,'utf8')!==text) throw new Error('Calibration input drift');
    if(result.code===null)throw new Error('Inconclusive calibration. '+result.output);
    if(result.shutdownError) throw new Error('Calibration shutdown could not be confirmed');
    results.push({code:result.code,output:result.output});
  }
  if(!sensitive(id,results[0],results[1])) throw new Error('Inconclusive calibration for '+id);
  return {id,positive:results[0],negative:results[1]};
}

export function calibrationRoot(repo:string) {
  const root = durableDirectory(join(repo,'calibration'));
  mkdirSync(root,{recursive:true});
  return root;
}
