import {findings,unique} from '../advisor/findings.js';
import { z } from 'zod';
import { controlJson } from '../control-response.js';

const description=z.string().trim().min(5).max(2000);
const response=z.strictObject({
  findings:findings.optional(),
  verdict:z.enum(['APPROVED','NEEDS_WORK','BLOCKED']),
  feedback:z.string().trim().min(1).max(8000),
  coverage:z.array(z.strictObject({ref:z.string(),observation:description,challenge:description})).default([]),
});

export function parsePilotAudit(text:string,refs:string[]){
  const result=response.safeParse(controlJson(text));
  if(!result.success)return;
  const {verdict,feedback,coverage}=result.data;
  try{unique(result.data.findings??[])}catch{return}
  if(verdict==='APPROVED'&&result.data.findings?.some(f=>f.blocking))return;
  const remaining=new Set(refs);
  for(const row of coverage)if(!remaining.delete(row.ref))return;
  if(verdict==='APPROVED' && (!refs.length || remaining.size))return;
  return {verdict,feedback:JSON.stringify({feedback,coverage})};
}

export const auditInstructions=[
  'Audit each ratified scenario. Cite the check or named human gate and describe what counterexample you tested against the evidence.',
  'Return a single JSON object {"verdict":"APPROVED|NEEDS_WORK|BLOCKED","feedback":"specific evidence or gap","coverage":[{"ref":"scopeId/scenarioId","observation":"evidence","challenge":"countercheck"}]}.',
  'Approval requires exactly one row per listed reference. Do not infer an inspection from a filename.',
].join('\n');
