// Trusted-local controller only. All requests from the page are intercepted.
// Product JavaScript never runs in this process.
import {chromium} from 'playwright-core';
import axe from 'axe-core';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,copyFileSync} from 'node:fs';
import {join} from 'node:path';

const env=process.env;
const dir=env.SYMPHONY_OUTPUT_DIR;
const compact=env.SYMPHONY_VIEW==='compact';
const viewport={width:compact?360:768,height:720};
const out=file=>join(dir,file);
const invoke=(bin,args)=>execFileSync(bin,args,{windowsHide:true,encoding:'utf8',timeout:6000,maxBuffer:2**20});
const inspect=file=>JSON.parse(invoke(env.SYMPHONY_FFPROBE,['-v','error','-show_streams','-of','json',file])).streams[0];
async function run(){
  const html=readFileSync('confirmation.html');
  const browser=await chromium.launch({executablePath:env.SYMPHONY_CHROMIUM,headless:true,chromiumSandbox:true,timeout:10000});
  const shutdown=()=>{void browser.close().catch(()=>{});};
  process.once('SIGTERM',shutdown);
  let report;
  const faults=new Set();
  const check=(ok,reason)=>{if(!ok)faults.add(reason);};
  try{
    const ctx=await browser.newContext({viewport,serviceWorkers:'block',acceptDownloads:false,
      colorScheme:compact?'dark':'light',reducedMotion:compact?'reduce':'no-preference',
      recordVideo:{dir,size:viewport}});
    ctx.setDefaultTimeout(4000);
    await ctx.route('**/*',route=>route.request().url()==='https://fixture.invalid/'?
      route.fulfill({status:200,contentType:'text/html',body:html}):route.abort());
    await ctx.tracing.start({screenshots:true,snapshots:true});
    await ctx.addInitScript(()=>{
      const events=[];
      Object.defineProperty(window,'readJourneyEvents',{value:()=>events.map(row=>({...row}))});
      const append=(event,value)=>events.push({event,value,ms:performance.now()});
      for(const event of ['playing','pause','ended','animationstart','animationend'])
        document.addEventListener(event,e=>{
          if(!e.isTrusted)return;
          if(e.target instanceof HTMLMediaElement){
            const a=e.target;
            events.push({event,value:a.id,ms:performance.now(),cue:a===document.getElementById('cue'),
              muted:a.muted,volume:a.volume,paused:a.paused,ended:a.ended,
              original:a.currentSrc===initialSource});
          }else append(event,e.target.id);
        },true);
      let initialSource;
      document.addEventListener('DOMContentLoaded',()=>{
        const cue=document.querySelector('#cue');
        initialSource=cue?.currentSrc || cue?.src;
                const result=document.querySelector('[role="status"]');
        if(result)new MutationObserver(()=>append('status',result.textContent)).observe(result,{subtree:true,childList:true,characterData:true});
      });
    });
    const page=await ctx.newPage();
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto('https://fixture.invalid/');
    const video=page.video();
    const button=page.getByRole('button',{name:'Save',exact:true});
    await button.waitFor();
    const status=page.getByRole('status');
    const playCount=()=>page.evaluate(()=>window.readJourneyEvents().filter(r=>r.event==='playing').length);
    await page.waitForFunction(()=>document.querySelector('#cue')?.readyState>=2);
    const wav=await page.locator('#cue').evaluate(a=>a.currentSrc);
    if(!wav.startsWith('data:audio/wav;base64,') || wav.length>2000000)throw Error('Missing bounded WAV');
    writeFileSync(out('cue.wav'),Buffer.from(wav.split(',')[1],'base64'),{flag:'wx'});
    const stream=inspect(out('cue.wav'));
    const lines=invoke(env.SYMPHONY_FFMPEG,['-v','error','-nostdin','-i',out('cue.wav'),
      '-af','ebur128=metadata=1:peak=true,ametadata=print:file=-','-f','null','-']).split(/\r?\n/);
    const measurement=Object.fromEntries(lines.filter(l=>l.startsWith('lavfi.r128.')).map(l=>l.split('=')));
    const peak=Number(measurement['lavfi.r128.true_peak']);
    const audio={rate:Number(stream.sample_rate),channels:stream.channels,seconds:Number(stream.duration),
      lufs:Number(measurement['lavfi.r128.I']),peak:peak<=0?null:20*Math.log10(peak)};
    if(peak<=0)faults.add('cue levels');
    else if(!Object.values(audio).every(Number.isFinite))throw Error('Missing loudness or peak measurement');
    check(audio.rate===48000 && audio.channels===1 && audio.seconds>=.4 && audio.seconds<=1 &&
      audio.lufs>=-38 && audio.lufs<=-12 && audio.peak<=-1,'cue levels');
    await ctx.setOffline(true);
    await button.focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(650);
    check(await status.innerText()==='Offline','offline state');
    check(await playCount()===0,'failure cue');
    check(await page.evaluate(()=>!localStorage.length),'offline write');
    const visible=()=>status.evaluate(el=>{
      const box=el.getBoundingClientRect();
      return el.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
        box.width>=12 && box.height>=8 && box.bottom>0 && box.top<innerHeight && box.left<innerWidth && box.right>0;
    });
    check(await visible(),'hidden failure');
    const failure=await page.screenshot({path:out('failure.png')});
    await ctx.setOffline(false);
    await button.press('Enter');
    await page.waitForTimeout(700);
    const events=await page.evaluate(()=>window.readJourneyEvents());
    const success=events.find(r=>r.event==='status' && r.value==='Saved 1');
    const sound=events.find(r=>r.event==='playing' && r.cue && r.value==='cue' && r.ms>=success?.ms);
    check(sound?.original && !sound.muted && sound.volume>0 && !sound.paused,'audible cue');
    check(!events.some(r=>r.event==='pause' && r.cue && r.ms>=success?.ms && !r.ended),'paused cue');
    check(await page.locator('#cue').evaluate((a,src)=>a.currentSrc===src && !a.muted && a.volume>0 &&
      (!a.paused || a.ended),wav),'cue source or playback changed');
    check(!!sound && sound.ms-success.ms<350,'cue timing');
    check(events.filter(r=>r.event==='playing').length===1,'cue count');
    check(compact ? !events.some(r=>r.event==='animationstart') : events.some(r=>r.event==='animationend'),'motion');
    check(await button.evaluate(b=>b===document.activeElement),'focus');
    check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'overflow');
    check(await visible() && await status.innerText()==='Saved 1','hidden success');
    const saved=await page.screenshot({path:out('success.png')});
    check(!failure.equals(saved),'identical status screenshots');
    await page.addScriptTag({content:axe.source});
    const violations=await page.evaluate(async()=>(await window.axe.run()).violations.map(v=>[v.id,v.impact]));
    check(!violations.some(([,severity])=>severity==='critical'||severity==='serious'),'accessibility');
    await page.getByRole('checkbox',{name:'Mute'}).check();
    const n=await playCount();
    await button.click();
    await page.waitForTimeout(650);
    check(await playCount()===n,'mute');
    await page.reload();
    check(await status.innerText()==='Saved 1' && await page.evaluate(()=>localStorage.length===1 && localStorage.record==='1'),'persistence');
    check(!errors.length,'page errors');
    await ctx.tracing.stop({path:out('trace.zip')});
    await ctx.close();
    copyFileSync(await video.path(),out('recording.webm'));
    for(const file of ['success.png','failure.png','recording.webm']){
      const meta=inspect(out(file));
      if(meta.width!==viewport.width||meta.height!==viewport.height)throw Error('Unexpected capture dimensions');
      invoke(env.SYMPHONY_FFMPEG,['-v','error','-xerror','-nostdin','-i',out(file),'-f','null','-']);
    }
    const durationMs=Number(invoke(env.SYMPHONY_FFPROBE,['-v','error','-show_entries','format=duration','-of','csv=p=0',out('recording.webm')]))*1000;
    if(!Number.isFinite(durationMs)||durationMs<1500)throw Error('Recording incomplete');
    report={version:1,durationMs,browser:browser.version(),axe:axe.version,viewport,compact,events,audio,violations,
      faults:[...faults],limitation:'Silent video and separate source cue. Playback timing comes from browser events.'};
  }finally{await browser.close();process.off('SIGTERM',shutdown);}
  writeFileSync(out('observation.json'),JSON.stringify(report),{flag:'wx'});
  const observed=faults.has('failure cue')?'failure cue':faults.size?[...faults].join(', '):'saved once with timed cue';
  console.log(JSON.stringify({assertion:'ui.confirmation',observed}));
  process.exitCode=faults.size?7:0;
}
run().catch(error=>{console.error(String(error));process.exitCode=8;});
