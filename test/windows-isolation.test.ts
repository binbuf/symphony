import assert from 'node:assert/strict';
import { test } from 'node:test';
import {connect,createServer,type AddressInfo} from 'node:net';
import { mkdirSync,readFileSync,writeFileSync,rmSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './helpers.js';
import { calibrate } from '../src/pilot/adapters.js';
import { execFileSync,spawnSync } from 'node:child_process';
import { isolatedWorker } from '../src/pilot/worker.js';
import type { PilotWorkspace } from '../src/pilot/workspace.js';

test('isolated pilot rejects Git execution settings and custom hooks before checkout',async t=>{
  const {assertPassiveGit}=await import('../src/pilot/windows.js');
  const root=tempDir('symphony-passive-');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const git=(...args:string[])=>execFileSync('git',['-C',root,...args]);
  git('init','-q');
  git('-c','user.name=test','-c','user.email=test@example.org','commit','--allow-empty','-qm','empty');
  assertPassiveGit(root);
  for(const key of ['core.sshCommand','core.askPass','credential.helper','alias.some-command']){
    git('config',key,'custom');
    assert.throws(()=>assertPassiveGit(root),/Git/);
    git('config','--unset',key);
  }
  mkdirSync(join(root,'plan'));
  writeFileSync(join(root,'plan','.gitattributes'),'*.md filter=unknown');
  assert.throws(()=>assertPassiveGit(root),/attributes/);
  rmSync(join(root,'plan','.gitattributes'));
  git('config','core.hooksPath','custom');
  assert.throws(()=>assertPassiveGit(root),/Git/);
  git('config','--unset','core.hooksPath');
  writeFileSync(join(root,'.git','hooks','post-checkout'),'untrusted');
  assert.throws(()=>assertPassiveGit(root),/hooks/);
});

test('isolated worker copies only approved regular files on clean exit and kills overdue work',
  {skip:process.platform!=='win32'},async t=>{
    const root=tempDir('symphony-worker-');
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const fixtures=join(root,'fixtures'),work=join(root,'project');
    mkdirSync(fixtures);mkdirSync(work);
    const old=process.env.SYMPHONY_FAKE_FIXTURES;
    process.env.SYMPHONY_FAKE_FIXTURES=fixtures;
    t.after(()=>{if(old)process.env.SYMPHONY_FAKE_FIXTURES=old;else delete process.env.SYMPHONY_FAKE_FIXTURES;});
    const w={controller:{root:work},row:{workspaces_dir:join(root,'private')},paths:{root:work},protectedPaths:['plan'],
      authorized(){},assertCurrent(){}} as unknown as PilotWorkspace;
    const fixture=join(fixtures,'action.jsonl');
    let n=0;
    const start=(path:string,readOnly=false,sleep=0)=>{
      writeFileSync(fixture,JSON.stringify({type:'fake_write',path,content:'ok'})+'\n'+JSON.stringify({type:'fake_sleep',ms:sleep}));
      return isolatedWorker(w,join(root,'stage'+n++),{bin:process.execPath,args:[join(process.cwd(),'dist','fake-agent.js'),fixture]},sleep?1000:10000,readOnly);
    };
    for(const path of ['plan/a','../outside','.git/config','a/.gitattributes','CON.txt'])assert.throws(()=>start(path));
    assert.throws(()=>start('ok.txt',true));
    for(const delay of [0,30000]){
      const name=delay?'lost.txt':'ok.txt';
      const r=start(name,false,delay);
      const p=spawnSync(r.spec.bin,r.spec.args,{env:r.env,cwd:r.cwd,encoding:'utf8',windowsHide:true,timeout:20000});
      r.finish(p.status===0);
      assert.equal(p.status,delay?124:0,p.stderr);
      assert.equal(existsSync(join(work,name)),!delay);
    }
    assert.equal(readFileSync(join(work,'ok.txt'),'utf8'),'ok');
  });

test('Windows CSV controls use the same isolated adapter for good and deliberately broken implementations',
  {skip:process.platform!=='win32',timeout:120000},async t=>{
    const root=tempDir('symphony-lowbox-controls-');
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    for(const id of ['csv.import-once','csv.invalid-row','csv.retain-data'] as const){
      const pair=await calibrate(root,id,true);
      assert.equal(pair.positive.code,0);
      assert.equal(pair.negative.code,7);
    }
  });

test('Windows isolated Node can write only staged data, without controller credentials, Git, network or child tools',
  {skip:process.platform!=='win32'},async t=>{
    const parent=tempDir('symphony-lowbox-');
    t.after(()=>rmSync(parent,{recursive:true,force:true}));
    const box=join(parent,'box');
    mkdirSync(box);
    const outside=join(parent,'holdout.txt');
    writeFileSync(outside,'frozen');
    const {containedNode}=await import('../src/pilot/windows.js');
    let connections=0;
    const server=createServer(s=>{connections++;s.destroy();});
    await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
    t.after(()=>{server.close();});
    const port=(server.address() as AddressInfo).port;
    await new Promise<void>((resolve,reject)=>{
      const local=connect(port,'127.0.0.1');
      local.on('error',reject);
      local.on('close',()=>resolve());
    });
    assert.equal(connections,1);
    connections=0;
    const program=[
      'const fs=require("node:fs"),cp=require("node:child_process");',
      'const holdout='+JSON.stringify(outside)+';',
      'function denied(fn){try{fn();return false}catch(e){return ["EPERM","EACCES","ENOENT","ERR_ACCESS_DENIED"].includes(e.code)}}',
      'fs.writeFileSync("result","local");',
      'const checks=[(process.env.LOCALAPPDATA===process.cwd()||process.env.LOCALAPPDATA.startsWith(process.cwd()+require("node:path").sep)),process.env.APPDATA===process.cwd(),denied(()=>fs.readFileSync(holdout)),denied(()=>fs.writeFileSync(holdout,"edited")),',
      'denied(()=>fs.writeFileSync("../approval","fake")), !process.env.SYMPHONY_CANARY, !fs.existsSync(".git"),',
      'denied(()=>cp.spawnSync(process.execPath,["--version"],{timeout:1000}))];',
      'const s=require("node:net").connect({host:"127.0.0.1",port:'+port+'});',
      's.setTimeout(2000,()=>{s.destroy();console.log(JSON.stringify([...checks,true]))});',
      's.on("error",e=>{console.log(JSON.stringify([...checks,["EACCES","EPERM","ETIMEDOUT"].includes(e.code)||e.code]))});',
      's.on("connect",()=>process.exit(3));',
    ].join('\n');
    process.env.SYMPHONY_CANARY='must-not-escape';
    t.after(()=>{delete process.env.SYMPHONY_CANARY;});
    const res=await containedNode(box,program,{timeoutMs:15000});
    assert.equal(res.code,0,res.output);
    assert.deepEqual(JSON.parse(res.output),[true,true,true,true,true,true,true,true,true]);
    assert.equal(connections,0);
    assert.equal(readFileSync(join(box,'work','result'),'utf8'),'local');
    assert.equal(readFileSync(outside,'utf8'),'frozen');
    assert.equal(existsSync(join(box,'approval')),false);
  });
