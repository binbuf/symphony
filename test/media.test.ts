import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../src/pilot/evidence.js';
import { fakeProvider } from '../src/providers/fake.js';
import { calibrate,controlSource } from '../src/pilot/adapters.js';

test('required modalities reject file hints with tools disabled, unknown models, swapped bytes and missing inspections',async()=>{
  const {requireInputs,verifyDelivery,validateObservations}=await import('../src/media.js');
  const bytes=Buffer.from('RIFF1234WAVEfmt ');
  const ref={artifactId:'cue',modality:'audio' as const,mimeType:'audio/wav',byteLength:bytes.length,sha256:digest(bytes)};
  const hints={...fakeProvider,inputs:()=>({modalities:['audio'],delivery:'file_tool'})};
  assert.throws(()=>requireInputs(hints,'test',['audio'],true),/unassessed/);
  assert.throws(()=>requireInputs(fakeProvider,'fixture-image',['audio'],true),/unassessed/);
  assert.throws(()=>requireInputs(fakeProvider,'unknown',['audio'],true),/unassessed/);
  assert.throws(()=>verifyDelivery([{...ref,bytes:Buffer.from('altered')}]),/artifact/);
  assert.throws(()=>verifyDelivery([{...ref,bytes}]),/artifact/);
  assert.ok(validateObservations([ref],[],true));
  const obs={artifactId:'cue',sha256:ref.sha256,atMs:120,dimension:'timing',observation:'Success click follows retry',score:2};
  assert.equal(validateObservations([ref],[obs],true),undefined);
  assert.ok(validateObservations([ref],[{...obs,score:1}],true));
  assert.ok(validateObservations([ref],[{...obs,sha256:'0'.repeat(64)}],true));
  assert.ok(validateObservations([ref],[{...obs,atMs:undefined}],true));
});

test('confirmation flow boots, retries and reopens, while an identical UI with a cue on failure is rejected',
  {skip:!process.env.SYMPHONY_CHROMIUM,timeout:120000},async t=>{
    const root=mkdtempSync(join(tmpdir(),'symphony-confirm-'));
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const pair=await calibrate(root,'ui.confirmation');
    assert.equal(pair.positive.code,0);
    assert.equal(pair.negative.code,7);
    assert.match(pair.negative.output,/failure cue/);
    const {runJourney}=await import('../src/journey.js');
    const product=join(root,'app');
    mkdirSync(product);
    writeFileSync(join(product,'confirmation.html'),controlSource('ui.confirmation'));
    const run=(name:string)=>{
      const out=join(root,name);mkdirSync(out);
      return runJourney(product,out,45000,true);
    };
    writeFileSync(join(product,'node.cmd'),'@exit /b 93');
    const hidden=await run('hidden');
    assert.equal(hidden.code,0,hidden.output);
    const meta=JSON.parse(readFileSync(join(root,'hidden','observation.json'),'utf8'));
    assert.ok(meta.audio.lufs<0 && meta.audio.peak<0 && meta.events.length);
    for(const file of ['success.png','cue.wav','recording.webm'])assert.ok(readFileSync(join(root,'hidden',file)).length>100);
    const app=controlSource('ui.confirmation');
    for(const [name,html] of [
      ['muted',app.replace('<audio ','<audio muted ')],
      ['hidden-status',app.replace('<p role','<p style="opacity:0" role')],
      ['paused',app.replace('cue.play();','cue.play().then(()=>cue.pause());')],
      ['swap',app.replace('cue.play();',"{cue.src+='#changed';cue.play();}")],
      ['silent',app.replace(/base64,([^"]+)/,(_,s)=>'base64,'+Buffer.from(s,'base64').fill(0,44).toString('base64'))],
    ]){
      writeFileSync(join(product,'confirmation.html'),html);
      const result=await run(name);
      assert.equal(result.code,7,name+' '+result.output);
    }
    const old=process.env.SYMPHONY_FFPROBE;
    try{
      process.env.SYMPHONY_FFPROBE=join(root,'missing');
      const missing=await run('missing');
      assert.equal(missing.code,null);
      assert.match(missing.output,/unassessed/i);
    }finally{process.env.SYMPHONY_FFPROBE=old;}
  });

test('pilot approval requires exact coverage and a countercheck for every contract scenario',async()=>{
  const {parsePilotAudit}=await import('../src/pilot/audit.js');
  const row={ref:'G01/save',observation:'One save after retry',challenge:'No success cue on failure'};
  const parse=(coverage:unknown[])=>parsePilotAudit(JSON.stringify({verdict:'APPROVED',feedback:'Confirmed',coverage}),[row.ref]);
  for(const bad of [[],[row,row],[{...row,ref:'other'}],[{...row,challenge:''}]])assert.equal(parse(bad)?.verdict,undefined);
  assert.equal(parse([row])?.verdict,'APPROVED');
  assert.equal(parsePilotAudit('VERDICT: APPROVED',[row.ref]),undefined);
});
