import {z} from 'zod';
import type { Attachment, DeliveredAttachment, Provider } from './providers/types.js';
import { digest,readBlob } from './pilot/evidence.js';
import type { PilotWorkspace } from './pilot/workspace.js';
import { UsageError } from './util.js';

export function requireInputs(provider:Provider,model:string|undefined,required:Attachment['modality'][],readOnly:boolean){
  const inputs=provider.inputs?.(model,readOnly);
  if(required.length && (!inputs || (inputs.delivery!=='native' && !(provider.name==='antigravity' && inputs.delivery==='file_tool' && required.every(m=>m==='image'))) || required.some(m=>!inputs.modalities.includes(m))))
    throw new UsageError('Media unassessed. '+provider.name+' '+model+' lacks native delivery for '+required.join(', '),4);
}

export function verifyDelivery(attachments:readonly DeliveredAttachment[]){
  const ids=new Set<string>();
  let total=0;
  for(const a of attachments){
    const b=a.bytes;
    total+=b.length;
    const format=a.modality==='audio' && a.mimeType==='audio/wav' && b.length>44 && b.toString('ascii',0,4)==='RIFF' && b.toString('ascii',8,12)==='WAVE' ||
      a.modality==='image' && a.mimeType==='image/png' && b.length>32 && b.subarray(0,8).toString('hex')==='89504e470d0a1a0a' ||
      a.modality==='video' && a.mimeType==='video/webm' && b.length>32 && b.subarray(0,4).toString('hex')==='1a45dfa3' ||
      a.modality==='pdf' && a.mimeType==='application/pdf' && b.length>32 && b.toString('ascii',0,5)==='%PDF-';
    if(!format || !a.artifactId || ids.has(a.artifactId) || total>24*1024*1024 || b.length!==a.byteLength || digest(b)!==a.sha256)
      throw new UsageError('Unassessed artifact '+a.artifactId,4);
    ids.add(a.artifactId);
  }
}

export const observationSchema=z.strictObject({
  artifactId:z.string().min(1),sha256:z.string().regex(/^[a-f0-9]{64}$/),
  atMs:z.number().nonnegative().optional(),region:z.string().trim().min(1).optional(),
  dimension:z.string().trim().min(1),observation:z.string().trim().min(5).max(1500),
  score:z.number().int().min(0).max(3),
});
export type MediaObservation=z.infer<typeof observationSchema>;

export function validateObservations(attachments:Attachment[],rows:MediaObservation[],pass:boolean){
  if(rows.length!==attachments.length)return 'Every artifact requires one observation';
  for(const a of attachments){
    const row=rows.find(r=>r.artifactId===a.artifactId);
    if(!row || row.sha256!==a.sha256)return 'Missing or stale observation '+a.artifactId;
    if(a.modality==='audio'||a.modality==='video'){
      if(row.atMs===undefined || row.atMs<0 || (a.durationMs!==undefined && row.atMs>=a.durationMs))return 'Missing or invalid timestamp';
    }else if(!row.region)return 'Name the inspected region or page';
    if(pass && row.score<2)return 'Essential dimension below floor. Report the material defect.';
  }
}

export function captureInputs(w:PilotWorkspace,attempts:string[]){
  const delivery:DeliveredAttachment[]=[];
  const measures:unknown[]=[];
  for(const id of attempts){
    const row=w.store.db.prepare("SELECT scenario,receipt FROM pilot_attempts WHERE id=? AND workspace_id=? AND criterion='ui.confirmation' AND status='passed'")
      .get(id,w.row.id);
    if(!row || !String(row.scenario).endsWith('/public'))continue;
    const files=JSON.parse(String(row.receipt)).artifacts;
    const report=JSON.parse(readBlob(w,files['observation.json']).toString());
    if(![report.audio?.seconds,report.durationMs].every(n=>Number.isFinite(n)&&n>0) ||
       !Number.isFinite(report.audio.seconds*1000)) throw new UsageError('Invalid capture duration',4);
    measures.push(report);
    for(const [file,modality,mimeType,durationMs] of [
      ['failure.png','image','image/png'],['success.png','image','image/png'],
      ['cue.wav','audio','audio/wav',report.audio.seconds*1000],['recording.webm','video','video/webm',report.durationMs],
    ] as const){
      const sha256=files[file];
      const bytes=readBlob(w,sha256);
      delivery.push({artifactId:id+'/'+file,modality,mimeType,sha256,bytes,byteLength:bytes.length,durationMs});
    }
  }
  verifyDelivery(delivery);
  return {delivery,measures};
}
