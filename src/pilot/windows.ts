import { execFileSync,spawn } from 'node:child_process';
import { copyFileSync,existsSync,mkdirSync,readdirSync,writeFileSync,readFileSync,unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { durableDirectory } from './identity.js';
import { digest } from './evidence.js';
import { git } from '../git.js';

// Git itself, its installation and the controller's account are trusted.
// Refuse repository-controlled command paths before materializing a worktree.
export function assertPassiveGit(root:string){
  const cfg=git(root,['config','--name-only','--list']);
  const local=git(root,['config','--local','--name-only','--list']);
  if(cfg.code || local.code ||
     /^(?:core\.(?:hooksPath|fsmonitor|attributesFile)|diff\.external|extensions\.worktreeConfig|remote\..*\.promisor)$/im.test(cfg.stdout) ||
     /^(?:include|includeIf|filter|diff|merge|gpg|submodule)\./im.test(local.stdout))
    throw new Error('Unsupported Git configuration for isolated execution');
  const common=git(root,['rev-parse','--path-format=absolute','--git-common-dir']);
  if(common.code || !common.stdout) throw new Error('Cannot inspect Git metadata');
  const hooks=durableDirectory(join(common.stdout,'hooks'));
  if(existsSync(hooks) && readdirSync(hooks).some(h=>!h.endsWith('.sample')))
    throw new Error('Disable custom Git hooks before isolated execution');
  const tree=git(root,['ls-tree','-rz','--name-only','HEAD']);
  if(tree.code || existsSync(join(common.stdout,'info','attributes')) ||
     tree.stdout.split('\0').some(p=>/(?:^|\/)\.git(?:attributes|modules)$/i.test(p)))
    throw new Error('Git attributes or submodules are unsupported for isolated execution');
}

const source=join(import.meta.dirname,'ContainedNode.cs');
export function isolationBinding(){
  if(process.platform!=='win32'||process.arch!=='x64'||!process.env.SystemRoot)
    throw new Error('A Windows x64 AppContainer is required');
  const compiler=join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
  if(!existsSync(compiler)||!existsSync(source)) throw new Error('Missing trusted Windows launcher or compiler');
  return {profile:'appcontainer-v1',compiler,helper:digest(readFileSync(source)),compilerHash:digest(readFileSync(compiler))};
}

interface BoundaryOptions {
  timeoutMs:number;
  prepare?:(work:string)=>void;
  onSpawn?:(pid:number)=>void;
  signal?:AbortSignal;
}

export function prepareContainedNode(root:string,script:string,options:BoundaryOptions){
  const {compiler}=isolationBinding();
  if(!Number.isSafeInteger(options.timeoutMs)||options.timeoutMs<=0||options.timeoutMs>2147483647)
    throw new Error('Invalid isolation timeout');
  if(durableDirectory(root)!==root||readdirSync(root).length) throw new Error('Expected a new empty staging directory');
  const runtime=join(root,'runtime');
  const work=join(root,'work');
  mkdirSync(runtime);
  mkdirSync(work);
  const helper=join(root,'helper.exe');
  const system=process.env.SystemRoot!;
  execFileSync(compiler,
    ['/nologo','/noconfig','/reference:System.dll','/platform:x64','/out:'+helper,source],
    {cwd:root,windowsHide:true,timeout:15000,env:{SystemRoot:system,TEMP:root,TMP:root}});
  copyFileSync(process.execPath,join(runtime,'node.exe'));
  writeFileSync(join(runtime,'entry.cjs'),script,{flag:'wx'});
  options.prepare?.(work);
  const env={SystemRoot:system,WINDIR:system,TEMP:work,TMP:work,HOME:work,USERPROFILE:work,
    LOCALAPPDATA:process.env.LOCALAPPDATA,APPDATA:process.env.APPDATA};
  return {helper,work,env,release:()=>unlinkSync(join(runtime,'node.exe'))};
}

export async function containedNode(root:string,script:string,options:BoundaryOptions){
  const start=performance.now();
  const {helper,env,release}=prepareContainedNode(root,script,options);
  const remaining=Math.floor(options.timeoutMs-(performance.now()-start));
  if(remaining<=0 || options.signal?.aborted) {
    release();
    return {code:null,output:'Isolated operation cancelled or expired'};
  }
  return new Promise<{code:number|null;output:string}>(resolve=>{
    const child=spawn(helper,[String(remaining)],{windowsHide:true,cwd:root,stdio:'pipe',env});
    const abort=()=>{child.kill();};
    options.signal?.addEventListener('abort',abort,{once:true});
    child.stdin.end();
    let output='';
    const append=(chunk:Buffer)=>{if(output.length<262144)output+=chunk.toString();};
    child.stdout.on('data',append);
    child.stderr.on('data',append);
    child.on('error',e=>{output=e.message;});
    child.on('close',code=>{
      options.signal?.removeEventListener('abort',abort);
      try {release();} catch {return resolve({code:null,output:'Cannot verify isolated runtime release'});}
      resolve({code:code===124||code===125||options.signal?.aborted?null:code,output:output.trim()});
    });
    try {if(child.pid) options.onSpawn?.(child.pid);} catch {abort();}
  });
}
