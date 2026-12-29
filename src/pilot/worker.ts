import { copyFileSync,lstatSync,mkdirSync,writeFileSync } from 'node:fs';
import { basename,dirname,join,resolve,isAbsolute,relative,sep } from 'node:path';
import { durableDirectory } from './identity.js';
import type { SpawnSpec } from '../providers/types.js';
import { UsageError } from '../util.js';
import { localFile,readRegular } from './evidence.js';
import { prepareContainedNode } from './windows.js';
import type { PilotWorkspace } from './workspace.js';

/** The fixture driver never sees the host repository. Only explicitly requested
 * regular files can cross back to the private worktree after a clean exit. */
export function isolatedWorker(w:PilotWorkspace,root:string,spec:SpawnSpec,ms:number,readOnly:boolean){
  if(!w.authorized || spec.bin!==process.execPath || spec.args.length!==2)
    throw new UsageError('An isolated built fixture driver is required',4);
  const [driver,fixture]=spec.args;
  const dist=import.meta.filename.endsWith('.ts')?resolve(import.meta.dirname,'../../dist'):import.meta.dirname;
  if(resolve(driver)!==join(dist,'fake-agent.js')) throw new UsageError('Unexpected fixture driver',4);
  const base=process.env.SYMPHONY_FAKE_FIXTURES;
  if(!base||!isAbsolute(base)||relative(durableDirectory(base),durableDirectory(dirname(fixture))))
    throw new UsageError('Supply an external fixture directory',4);
  for(const parent of [w.controller.root,w.row.workspaces_dir]){
    const diff=relative(durableDirectory(parent),durableDirectory(base));
    if(!isAbsolute(diff)&&!diff.startsWith('..'+sep)) throw new UsageError('Keep isolated provider fixtures outside the project',4);
  }
  const contents=readRegular(base,basename(fixture),1048576).toString('utf8');
  const allowed=new Set<string>();
  for(const line of contents.split('\n').filter(s=>s.trim())){
    const event=JSON.parse(line);
    if(event.type==='fake_run'||event.type==='fake_rm') throw new UsageError('Unavailable tool in isolated worker',4);
    if(event.type!=='fake_write') continue;
    const name=event.path;
    if(readOnly || typeof name!=='string'||/(^|\/)(?:\.|node_modules(?:\/|$)|symphony\.config\.)/i.test(name) ||
      w.protectedPaths.some(p=>name.toLowerCase()===p.toLowerCase() || name.toLowerCase().startsWith(p.toLowerCase()+'/')))
      throw new UsageError('Worker output outside allowed scope',4);
    localFile(w.paths.root,name);
    allowed.add(name);
  }
  const script='process.argv[2]=require("node:path").join(__dirname,"fixture.jsonl");import("./driver.mjs");';
  mkdirSync(root);
  const launch=prepareContainedNode(root,script,{timeoutMs:ms});
  try {
    copyFileSync(driver,join(root,'runtime','driver.mjs'));
    writeFileSync(join(root,'runtime','fixture.jsonl'),contents,{flag:'wx'});
  } catch(e){launch.release();throw e;}
  return {
    spec:{bin:launch.helper,args:[String(ms)],stdinPayload:spec.stdinPayload},
    cwd:root,env:launch.env,release:launch.release,
    finish(ok:boolean){
      launch.release();
      if(!ok || !allowed.size) return;
      w.assertCurrent();
      w.authorized?.();
      const edits=[...allowed].map(name=>{
        const path=localFile(w.paths.root,name);
        const current=lstatSync(path,{throwIfNoEntry:false});
        if(current && (!current.isFile() || current.nlink!==1)) throw new UsageError('Unsafe worker destination',4);
        return {path,data:readRegular(launch.work,name)};
      });
      for(const edit of edits){
        mkdirSync(dirname(edit.path),{recursive:true});
        writeFileSync(edit.path,edit.data);
      }
    },
  };
}
