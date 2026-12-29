import {createHash} from 'node:crypto';
import {closeSync,lstatSync,openSync,readFileSync,readSync,realpathSync} from 'node:fs';
import {dirname,relative,resolve,isAbsolute} from 'node:path';
import {z} from 'zod';
import {UsageError} from './util.js';
import {digest} from './pilot/evidence.js';
import {verifyDelivery} from './media.js';
import type {Config} from './config.js';
import type {DeliveredAttachment} from './providers/types.js';

const metadata=z.record(z.string(),z.json()).refine(v=>Object.keys(v).length>0);
const schema=z.strictObject({
  version:z.literal(1),revision:z.string().regex(/^[a-f0-9]{40,64}$/),
  settings:metadata,measurements:metadata,
  localEvidence:z.array(z.strictObject({
    file:z.string().min(1).max(1024),sha256:z.string().regex(/^[a-f0-9]{64}$/),
  })).max(10000).optional(),
  artifacts:z.array(z.strictObject({
    artifactId:z.string().regex(/^[\w.-]{1,128}$/),file:z.string().min(1),
    sha256:z.string().regex(/^[a-f0-9]{64}$/),
    modality:z.enum(['image','video','audio','pdf']),mimeType:z.string(),
    durationMs:z.number().positive().optional(),
  })).min(1).max(40)
});

// Resolve beneath the declared capture directory. Never follow an artifact
// symlink or allow a manifest to attach arbitrary files elsewhere on the host.
function localPath(base:string,name:string,limit:number){
  const parts=name.split(/[\\/]/);
  if(isAbsolute(name)||parts.some(p=>!p||p==='..'||p==='.'||p.includes(':')))
    throw new UsageError('Invalid capture path',4);
  let path=base;
  for(const part of parts){
    path=resolve(path,part);
    if(lstatSync(path).isSymbolicLink())throw new UsageError('Linked capture path',4);
  }
  const rel=relative(realpathSync(base),realpathSync(path));
  const stat=lstatSync(path);
  if(isAbsolute(rel)||rel.startsWith('..')||!stat.isFile()||stat.nlink!==1||stat.size>limit)
    throw new UsageError('Invalid capture file or size',4);
  return path;
}

function local(base:string,name:string,limit:number){
  const path=localPath(base,name,limit);
  return {path,bytes:readFileSync(path)};
}

// Large local evidence stays on disk. Only artifacts explicitly selected for
// provider delivery enter the media payload.
function checkLocalEvidence(base:string,items:{file:string;sha256:string}[]){
  const buffer=Buffer.allocUnsafe(256*1024);
  for(const item of items){
    const hash=createHash('sha256');
    const fd=openSync(localPath(base,item.file,Number.MAX_SAFE_INTEGER),'r');
    try{
      for(;;){
        const n=readSync(fd,buffer);
        if(!n)break;
        hash.update(buffer.subarray(0,n));
      }
    }finally{closeSync(fd);}
    if(hash.digest('hex')!==item.sha256)throw new UsageError('Changed local evidence '+item.file,4);
  }
}

// Expected defects in project-produced evidence are actionable. Never soften
// validation of a bound receipt or turn unexpected controller errors into work.
export function inspectCaptures(root:string,config:Config,tree:string | undefined) {
  try {
    return {ok:true as const, captures:readPackage(root,config,tree)};
  } catch (err) {
    let detail:string;
    if(err instanceof z.ZodError)detail='Invalid manifest field '+(err.issues[0]?.path.join('.') || 'root');
    else if(err instanceof SyntaxError)detail='Invalid manifest JSON';
    else if(err instanceof UsageError)detail=err.message;
    else if(err instanceof Error && 'code' in err && ['ENOENT','ENOTDIR','EISDIR','EACCES','EPERM','ELOOP'].includes(String(err.code)))
      detail='Missing or unreadable manifest or evidence file ('+err.code+')';
    else throw err;
    return {ok:false as const,detail};
  }
}

export function standardCaptures(root:string,config:Config,tree:string){
  return readPackage(root,config,tree);
}

function readPackage(root:string,config:Config,tree:string|undefined){
  const {captureManifest,requiredModalities=[]}=config.goals.artPass;
  if(!captureManifest)return;
  if(config.execution.profile!=='standard')throw new UsageError('Capture manifests require standard mode',4);
  const file=local(root,captureManifest,4*1024*1024);
  const data=schema.parse(JSON.parse(file.bytes.toString('utf8')));
  if(tree!==undefined && data.revision!==tree)throw new UsageError('Stale capture manifest. Expected tree '+tree,4);
  let remaining=24*1024*1024;
  const files:DeliveredAttachment[]=data.artifacts.map(({file:name,...a})=>{
    if((a.modality==='video'||a.modality==='audio')&&!a.durationMs)throw new UsageError('Required capture duration missing',4);
    const {bytes}=local(dirname(file.path),name,remaining);
    remaining-=bytes.length;
    return {...a,byteLength:bytes.length,bytes};
  });
  verifyDelivery(files);
  if(data.localEvidence?.length)checkLocalEvidence(dirname(file.path),data.localEvidence);
  const delivery=files.filter(a=>requiredModalities.includes(a.modality));
  if(requiredModalities.some(m=>!delivery.some(a=>a.modality===m)))
    throw new UsageError('Required modality missing from capture manifest',4);
  const captureHash=digest(file.bytes);
  return {revision:data.revision,artifacts:data.artifacts.map(a=>a.file),captureHash,delivery,measures:[{revision:data.revision,captureHash,settings:data.settings,measurements:data.measurements}]};
}
