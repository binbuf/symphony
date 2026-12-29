// Local data processing only. No provider, git mutation, budget authorization or publication.
import {readFileSync} from 'node:fs';
import {controlJson} from '../control-response.js';
import {briefs,makePlan,blind,score} from './trials.js';
import {packets,gradeReplay} from './packets.js';
import {replay,shadow} from './replay.js';
import {z} from 'zod';

function read(path:string){
  const data=controlJson('{"input":'+readFileSync(path,'utf8')+'}');
  return z.strictObject({input:z.unknown()}).parse(data).input;
}
const trace=z.array(z.strictObject({
  snapshot:z.string().min(1),binding:z.string().min(1),safe:z.boolean(),stateless:z.boolean(),uniqueCritical:z.boolean(),
}));
function main([action,a,b,c]:string[]){
  switch(action){
    case 'briefs':return briefs;
    case 'deliberation':return import('./deliberation.js').then(async m=>{const report=await m.deliberation();if(report.failures.length)process.exitCode=1;return report;});
    case 'replay':return replay();
    case 'packets':return packets(a);
    case 'grade':return gradeReplay(a,read(b));
    case 'shadow':return shadow(trace.parse(read(a)),Number(b));
    case 'plan':return makePlan(read(a));
    case 'blind':return blind(makePlan(read(a)),read(b),c==='reverse');
    case 'score':return score(makePlan(read(a)),read(b),read(c));
    default:throw Error('See docs/evaluation.md for briefs, deliberation, replay, packets, grade, shadow, plan, blind and score.');
  }
}
try{console.log(JSON.stringify(await main(process.argv.slice(2)),null,2));}
catch(e){console.error((e as Error).message);process.exitCode=1;}
