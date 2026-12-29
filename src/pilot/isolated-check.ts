import { randomUUID } from 'node:crypto';
import { cpSync,existsSync,lstatSync,mkdirSync,readdirSync,writeFileSync } from 'node:fs';
import { dirname,join } from 'node:path';
import type { VerifyResult } from '../verify.js';
import { adapterCommand,adapters,type AdapterId } from './adapters.js';
import { digest,localFile,readRegular } from './evidence.js';
import { containedNode } from './windows.js';

interface Options {
  home:string; product:string; output:string; command:string; criterion:string; timeoutMs:number;
  signal?:AbortSignal; onSpawn:(pid:number)=>void;
}

/** Only controller code evaluates predicates. Each candidate subprocess gets
 * materialized product files, a single public or private input and declared state.
 * No process gets the controller evaluator or an authoritative output path. */
class ShutdownFailure extends Error {}
export async function isolatedCheck(o:Options):Promise<VerifyResult>{
  try {return await execute(o);}
  catch(e){
    if(e instanceof ShutdownFailure)return {ok:false,code:null,output:e.message,shutdownError:e.message};
    throw e;
  }
}
async function execute(o:Options):Promise<VerifyResult>{
  const end=performance.now()+o.timeoutMs;
  const invoke=async(script:string,inputs:Record<string,Buffer>={})=>{
    const root=join(dirname(o.home),'b-'+randomUUID().slice(0,18));
    mkdirSync(root);
    const work=join(root,'work');
    const run=await containedNode(root,script,{
      timeoutMs:Math.floor(end-performance.now()),signal:o.signal,onSpawn:o.onSpawn,
      prepare:dir=>{
        for(const name of readdirSync(o.product))
          cpSync(join(o.product,name),join(dir,name),{recursive:true,force:false,errorOnExist:true});
        for(const [name,bytes] of Object.entries(inputs)) writeFileSync(localFile(dir,name),bytes,{flag:'wx'});
      },
    });
    if(run.shutdownError)throw new ShutdownFailure(run.shutdownError);
    return {...run,work};
  };
  const inconclusive=():VerifyResult=>({ok:false,code:null,output:'Isolated check failed to run or returned invalid evidence'});
  if(o.command!==adapterCommand){
    const file=/^node ([a-zA-Z0-9_./-]+\.c?js)$/.exec(o.command)?.[1];
    if(!file || !lstatSync(localFile(o.product,file)).isFile()) throw new Error('An isolated check requires node <relative-script.js> without shell syntax');
    const r=await invoke('const file=require("node:path").resolve('+JSON.stringify(file)+');process.argv[1]=file;require(file);');
    return {ok:r.code===0,code:r.code,output:r.output};
  }
  if(!Object.hasOwn(adapters,o.criterion)) return inconclusive();
  const id=o.criterion as AdapterId;
  const result=(observed:string,ok:boolean):VerifyResult=>({ok,code:ok?0:7,output:JSON.stringify({assertion:id,observed})});
  if(id==='greet.result'){
    const r=await invoke('console.log(JSON.stringify(require(require("node:path").resolve("greet.cjs")).greet()));');
    if(r.code===null) return inconclusive();
    return result(r.code===0 && ['42','0'].includes(r.output)?r.output:'wrong result',r.code===0 && r.output==='42');
  }
  const rows:string[][]=JSON.parse(readRegular(o.output,'case.json').toString()).rows;
  const importer='const file=require("node:path").resolve("import.cjs");process.argv=[process.execPath,file,';
  let state:Buffer|undefined;
  const call=async(data?:string[][])=>{
    const inputs:Record<string,Buffer>={};
    if(data) inputs['input.csv']=Buffer.from('id,cents\n'+data.map(row=>row.join(',')).join('\n')+'\n');
    if(state) inputs['state.json']=state;
    const r=await invoke(importer+(data?'"input.csv"':'"--list"')+',"state.json"];require(file);',inputs);
    const path=localFile(r.work,'state.json');
    if(existsSync(path)) state=readRegular(r.work,'state.json');else state=undefined;
    return r;
  };
  for(let i=0;i<2;i++){
    const imported=await call(rows);
    if(imported.code!==0) return imported.code===null?inconclusive():result('import failed',false);
  }
  type Row={id:string;cents:number};
  const reopen=async()=>{
    const r=await call();
    if(r.code!==0) return undefined;
    const list:Row[]=JSON.parse(r.output);
    if(!Array.isArray(list)||list.some(row=>typeof row.id!=='string'||!Number.isSafeInteger(row.cents))) return undefined;
    return {report:[list.length,new Set(list.map(row=>row.id)).size,list.reduce((n,row)=>n+row.cents,0)].join('/'),
      exact:list.length===12&&rows.every(([key,cents])=>list.some(r=>r.id===key.replace(/"/g,'')&&r.cents===Number(cents.replace(/"/g,''))))};
  };
  const before=await reopen();
  if(!before) return inconclusive();
  if(id==='csv.import-once') return result(before.report,before.exact);
  const prior=state && digest(state);
  const invalid=await call([['new-a','1'],['new-b','2'],['bad','invalid']]);
  if(invalid.code===null) return inconclusive();
  if(invalid.code!==4 || JSON.parse(invalid.output).line!==4) return result('line mismatch',false);
  const unchanged=!!prior && !!state && digest(state)===prior;
  const after=await reopen();
  if(!after) return inconclusive();
  if(id==='csv.invalid-row') return result('4/'+(unchanged?'unchanged':'changed'),unchanged&&before.exact&&after.exact);
  return result(after.report,before.exact&&after.exact);
}
