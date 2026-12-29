import { createRequire } from 'node:module';
import { isAbsolute,join } from 'node:path';
import { copyFileSync,mkdtempSync,readFileSync,realpathSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { digest,readRegular } from './pilot/evidence.js';
import { childEnvironment } from './pilot/environment.js';
import { runVerify,type VerifyResult } from './verify.js';

export const journeyFiles=['observation.json','success.png','failure.png','cue.wav','recording.webm','trace.zip'];
const helper=join(import.meta.dirname,import.meta.filename.endsWith('.ts')?'../scripts':'','confirmation.mjs');
const runtime=createRequire(import.meta.url);
function binary(key:string){
  const path=process.env[key];
  if(!path || !isAbsolute(path))throw new Error('Set an absolute '+key);
  return realpathSync.native(path);
}

export function journeyBinding(){
  const browser=binary('SYMPHONY_CHROMIUM'),decoder=binary('SYMPHONY_FFMPEG'),probe=binary('SYMPHONY_FFPROBE');
  const cache=binary('PLAYWRIGHT_BROWSERS_PATH');
  const recorder=join(cache,'ffmpeg-1013',process.platform==='win32'?'ffmpeg-win64.exe':'ffmpeg-linux');
  const tools=[helper,browser,decoder,probe,recorder,runtime.resolve('playwright-core/package.json'),runtime.resolve('axe-core/axe.min.js')];
  return {browser,decoder,probe,cache,hashes:tools.map(path=>digest(readFileSync(path)))};
}

export async function runJourney(product:string,out:string,ms:number,hidden:boolean,onSpawn?:(pid:number)=>void,signal?:AbortSignal):Promise<VerifyResult>{
  let scratch:string|undefined;
  let release=true;
  try{
    const start=performance.now();
    const tools=journeyBinding();
    // Playwright's profile, trace and capture filenames can exceed MAX_PATH in a durable workspace.
    scratch=mkdtempSync(join(realpathSync.native(tmpdir()),'sy-ui-'));
    const env=childEnvironment(join(scratch,'runtime'));
    Object.assign(env,{SYMPHONY_CHROMIUM:tools.browser,SYMPHONY_FFMPEG:tools.decoder,SYMPHONY_FFPROBE:tools.probe,
      PLAYWRIGHT_BROWSERS_PATH:tools.cache,SYMPHONY_OUTPUT_DIR:scratch,SYMPHONY_VIEW: hidden?'compact':'regular'});
    const remaining=Math.floor(ms-(performance.now()-start));
    if(remaining<1)throw new Error('Runtime deadline expired');
    const result=await runVerify(product,[helper],remaining,undefined,
      {replacementEnv:env,onSpawn,signal});
    release=!result.shutdownError;
    if(result.code===0 || result.code===7){
      for(const file of journeyFiles){
        const expected=digest(readRegular(scratch,file));
        copyFileSync(join(scratch,file),join(out,file),1);
        if(digest(readRegular(out,file))!==expected)throw new Error('Capture changed during copy');
      }
      return result;
    }
    return {...result,ok:false,code:null,output:'Runtime unassessed. '+result.output};
  }catch(e){return {ok:false,code:null,output:'Runtime unassessed. '+String(e)};}
  finally{
    if(release && scratch)try {
      if(realpathSync.native(scratch)!==scratch)throw new Error('Scratch location changed');
      rmSync(scratch,{recursive:true,force:true,maxRetries:3});
    }catch(e){process.emitWarning('Journey cleanup failed: '+String(e));}
  }
}

// A short synthetic noise burst for the test interface. The evaluator measures
// the candidate's exported bytes and the browser's actual playback event.
function notification(){
  const n=24000,buf=Buffer.alloc(44+n*2);
  buf.write('RIFF');buf.writeUInt32LE(buf.length-8,4);buf.write('WAVEfmt ',8);
  buf.writeUInt32LE(16,16);buf.writeUInt16LE(1,20);buf.writeUInt16LE(1,22);
  buf.writeUInt32LE(48000,24);buf.writeUInt32LE(96000,28);buf.writeUInt16LE(2,32);buf.writeUInt16LE(16,34);
  buf.write('data',36);buf.writeUInt32LE(n*2,40);
  let state=14;
  for(let i=0;i<n;i++){
    state=state*16807%2147483647;
    buf.writeInt16LE(Math.round((state/2147483647-.5)*11000*Math.exp(-7*i/n)),44+i*2);
  }
  return buf.toString('base64');
}

export function sampleApp(mutant=false){
  return `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width">
<title>Confirmation</title><style>body{background:#17314b;color:white;font:18px system-ui;margin:24px}
button{background:#e6fff2;color:#113323;border:0;padding:14px 22px;font:inherit;border-radius:6px}
@media(prefers-reduced-motion:no-preference){.saved{animation:in 240ms ease-out}}@keyframes in{from{transform:translateY(8px);opacity:.4}}</style>
<main><h1>Save a copy</h1><button id="save">Save</button> <label><input type="checkbox" id="mute">Mute</label>
<p role="status" id="result"></p><audio id="cue" preload="auto" src="data:audio/wav;base64,${notification()}"></audio></main>
<script>
const result=document.querySelector('#result'),save=document.querySelector('#save'),cue=document.querySelector('#cue');
result.textContent=localStorage.hasOwnProperty('record')?'Saved 1':'Ready';
save.onclick=()=>{
  if(!navigator.onLine){result.textContent='Offline';${mutant?'cue.play();':''}return;}
  localStorage.setItem('record','1');result.textContent='Saved 1';result.className='saved';
  if(!document.querySelector('#mute').checked)cue.play();
  save.focus();
};
</script></html>`;
}
