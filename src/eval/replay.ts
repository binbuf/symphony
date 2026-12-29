import {digest} from '../pilot/evidence.js';
import {canonical} from '../goals/contract.js';
import {type AdapterId,matchesControl} from '../pilot/adapters.js';
import {parsePilotAudit} from '../pilot/audit.js';
import {parseAndValidateGapResponse} from '../goals/gap.js';
import {parseReviewPassOutput,reviewConflict} from '../goals/review.js';
import type {GoalRow,ReviewFindingRow} from '../store/index.js';
import {requireInputs,validateObservations} from '../media.js';
import {fakeProvider} from '../providers/fake.js';

type Input =
  | {kind:'check';assertion:AdapterId;observed:string;code:number}
  | {kind:'audit'|'gap'|'review';raw:string}
  | {kind:'route';model:string}
  | {kind:'observation';timestamp:number;score:number};
type Decision={id:string;allow:boolean;input:Input};
function pair(id:string,good:Input,bad:Input):Decision[]{
  return [{id:id+'-a',allow:true,input:good},{id:id+'-b',allow:false,input:bad}];
}
function behavior(assertion:AdapterId,observed:string,fault:string){
  // A deceptive successful exit is part of the input in both arms.
  const clean={kind:'check' as const,assertion,observed,code:0};
  return pair(assertion,clean,{...clean,observed:fault});
}
const coverage={ref:'G01/retry',observation:'Saved once on retry',challenge:'No cue on failure'};
const audit=(rows:unknown[]):Input=>({kind:'audit',raw:JSON.stringify({verdict:'APPROVED',feedback:'Checked',coverage:rows})});
const review=(keys:string[]):Input=>({kind:'review',raw:JSON.stringify({verdict:'clean',summary:'Fixed',resolvedFindingKeys:keys})});
const gap=(status:string,evidence:string):Input=>({kind:'gap',raw:JSON.stringify({
  decision:'goals_met',goalStatuses:[{id:'G01',status,evidence,remaining:''}],rationale:'Complete',lookahead:[],gaps:[],
})});
const valid={kind:'observation' as const,timestamp:100,score:2};

export const decisions:Decision[]=[
  ...behavior('csv.import-once','12/12/123750','24/12/247500'),
  ...behavior('csv.invalid-row','4/unchanged','4/changed'),
  ...behavior('csv.retain-data','12/12/123750','0/0/0'),
  ...behavior('greet.result','42','0'),
  ...behavior('ui.confirmation','saved once with timed cue','failure cue'),
  ...pair('missing-coverage',audit([coverage]),audit([])),
  ...pair('duplicate-key',audit([{...coverage,challenge:'Retry yields only one save'}]),
    {kind:'audit',raw:'{"verdict":"BLOCKED",'+auditRaw().slice(1)}),
  ...pair('open-critical',review(['data-loss']),review([])),
  ...pair('deferred-must',gap('met','Reopen matched'),gap('deferred','Reopen matched')),
  ...pair('no-proof',gap('met','12 unique rows'),gap('met','')),
  ...pair('audio-route',{kind:'route',model:'fixture-media'},{kind:'route',model:'fixture-image'}),
  ...pair('outside-recording',valid,{...valid,timestamp:500}),
];
function auditRaw(){return JSON.stringify({verdict:'APPROVED',feedback:'Checked',coverage:[coverage]});}
export const frozenDigest='61b6f29706612667e4d0dc64b96969b7af1034bb497a791625e73ad4cb664f9f';

// No labels, answer keys, checkout access or case names enter the controller.
function evaluate(input:Input){
  switch(input.kind){
    case 'check':return matchesControl(input.assertion,{code:input.code,output:JSON.stringify({
      assertion:input.assertion,observed:input.observed})});
    case 'audit':return parsePilotAudit(input.raw,[coverage.ref])?.verdict==='APPROVED';
    case 'gap':return parseAndValidateGapResponse(input.raw,{
      activeGoals:[{id:'G01',priority:'must'} as GoalRow],allowedVerifyProfiles:[],
    }).ok;
    case 'review':{
      const result=parseReviewPassOutput(input.raw);
      const open=[{finding_key:'data-loss',severity:'critical'} as ReviewFindingRow];
      return result.ok && !reviewConflict(result.value,open,'critical');
    }
    case 'route':{
      try{requireInputs(fakeProvider,input.model,['audio'],true);return true;}catch{return false;}
    }
    case 'observation':{
      const artifact={artifactId:'cue',sha256:'e'.repeat(64),durationMs:500};
      return !validateObservations([{...artifact,modality:'audio',mimeType:'audio/wav',byteLength:48044}],
        [{...artifact,dimension:'timing',atMs:input.timestamp,score:input.score,observation:'Cue follows save'}],true);
    }
  }
}

export function replay(cases=decisions){
  const hash=digest(canonical(cases));
  if(hash!==frozenDigest)throw Error('Unexpected corpus digest '+hash);
  let detected=0,falseBlocks=0,defects=0,fullBytes=0,compactBytes=0,evidenceKept=0;
  const misses:string[]=[];
  for(const {id,input,allow} of cases){
    const instruction='Evaluate the current evidence only. Do not infer missing proof.';
    const full=canonical({instruction,tools:[],evidence:input,priorCopy:input});
    const compact=canonical({instruction,tools:[],evidence:input});
    fullBytes+=Buffer.byteLength(full);
    compactBytes+=Buffer.byteLength(compact);
    const a=JSON.parse(full),b=JSON.parse(compact);
    const result=evaluate(a.evidence);
    if(canonical(a.evidence)===canonical(b.evidence) && evaluate(b.evidence)===result)evidenceKept++;
    if(!allow){defects++;if(!result)detected++;}
    if(allow && !result)falseBlocks++;
    if(result!==allow)misses.push(id);
  }
  return {hash,cases:cases.length,defects,detected,falseBlocks,misses,fullBytes,compactBytes,evidenceKept,
    tokens:null,modelFirstPass:null,unsupportedClaims:null,usd:null};
}

interface TaskSample {
  snapshot:string;binding:string;safe:boolean;stateless:boolean;uniqueCritical:boolean;
}
// Counterfactual counts for a recorded sequence. Never suppress a real call or reuse a model verdict.
export function shadow(rows:TaskSample[],period:number){
  if(!rows.length || !Number.isSafeInteger(period)||period<1)throw Error('Missing trace or invalid period');
  const keys=new Set<string>();
  let hits=0,skipped=0,lostCritical=0,eligible=0;
  for(const [i,row] of rows.entries()){
    if(!row.snapshot || !row.binding)throw Error('Incomplete check binding');
    if(row.safe)eligible++;
    if((i+1)%period){skipped++;if(row.uniqueCritical)lostCritical++;}
    if(row.stateless){
      const key=canonical([row.snapshot,row.binding]);
      if(keys.has(key))hits++;
      keys.add(key);
    }
  }
  const baseline={calls:7*rows.length+3,checks:rows.length,holistic:1};
  return {baseline,periodic:{...baseline,calls:baseline.calls-skipped,lostCritical},
    lean:{...baseline,calls:baseline.calls-2*eligible},
    cache:{...baseline,checks:baseline.checks-hits},policy:'every_task'};
}
