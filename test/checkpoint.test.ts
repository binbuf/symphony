import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadConfig} from '../src/config.js';
import {checkpointFocus,checkpointStates,eligibleItems} from '../src/goals/checkpoint.js';
import {parseAndValidateGapResponse} from '../src/goals/gap.js';
import {resolvePaths} from '../src/paths.js';
import type {GoalRow} from '../src/store/index.js';
import {tempDir} from './helpers.js';

const rules=[
  {item:'release',focusGoals:['G01'],checkpoint:{required:['restart','recovery'],maxStalledTasks:2}},
  {item:'second',focusGoals:['G02'],checkpoint:{required:['exchange'],maxStalledTasks:1}},
];

test('checkpoint configuration rejects ambiguous or impossible evidence targets',()=>{
  const dir=tempDir(), paths=resolvePaths(dir);
  mkdirSync(join(dir,'.symphony'),{recursive:true});
  const parse=(required:string[],focusGoals?:string[],maxStalledTasks=2)=>{
    const calibration={item:'ref',focusGoals,checkpoint:{required,maxStalledTasks},following:[{item:'other'}]};
    writeFileSync(join(dir,'.symphony/symphony.config.yaml'),JSON.stringify({goals:{calibration}}));
    return loadConfig(paths).config.goals.calibration;
  };
  assert.deepEqual(parse(['restart'],['G01'])?.checkpoint?.required,['restart']);
  assert.throws(()=>parse(['restart']));
  for(const bad of [[],['ref'],['other'],['restart','restart'],['bad id']])assert.throws(()=>parse(bad,['G01']));
  assert.throws(()=>parse(['restart'],['G01'],0));
});

test('checkpoint readiness needs the submission and all current outcomes, independently per peer',()=>{
  assert.deepEqual(eligibleItems(rules,['release','recovery','second','exchange']),['recovery','second','exchange']);
  assert.deepEqual(eligibleItems(rules,['restart','recovery']),['restart','recovery']);
  const complete=['restart','recovery','release'];
  assert.deepEqual(eligibleItems(rules,complete),complete);
  assert.deepEqual(eligibleItems([{item:'release'}],['release']),['release']);
});

test('checkpoint credits each outcome once, ignores pivots, discarded proposals and peer gains',()=>{
  const first={item:'release',task:'D01'};
  let state=checkpointStates(rules,['restart']);
  state=checkpointStates(rules,[],state,first);
  assert.equal(state[0].stalled,1);
  state=checkpointStates(rules,['restart','exchange','other'],JSON.parse(JSON.stringify(state)),{...first,task:'renamed'});
  assert.deepEqual(state.map(s=>s.stalled),[2,0]);
  state=checkpointStates(rules,['restart','exchange'],state);
  assert.equal(state[0].attempts,2);
  state=checkpointStates(rules,['restart','exchange','recovery'],state,{item:'second',task:'D03'});
  assert.deepEqual(state.map(s=>s.stalled),[0,1]);
  assert.deepEqual(state.map(s=>s.attempts),[2,1]);
});

test('only completed prerequisites spend setup allowance, without resetting stalls or charging twice',()=>{
  const guarded=[{...rules[0],checkpoint:{...rules[0].checkpoint,setupBudget:1}},rules[1]];
  const attempt={item:'release',task:'D01',seconds:7};
  const setup={...attempt,task:'D02',completedPrerequisite:true};
  const first=checkpointStates(guarded,[],[],attempt);
  const second=checkpointStates(guarded,[],first,setup);
  assert.deepEqual(second,checkpointStates(guarded,[],JSON.parse(JSON.stringify(first)),setup));
  assert.equal(second[0].setupUsed,1);
  assert.equal(second[0].stalled,1);
  assert.equal(second[0].attempts,2);
  assert.equal(second[0].sessionSeconds,14);
  assert.equal(second[1].attempts,0);
  assert.equal(checkpointStates(guarded,[],second,{...setup,task:'D03'})[0].stalled,2);
  assert.equal(checkpointStates(rules,[],[],setup)[0].stalled,1);
  const advanced=checkpointStates(guarded,['restart'],first,setup)[0];
  assert.equal(advanced.stalled,0);
  assert.equal(checkpointFocus(guarded[0],['restart'],advanced).setupRemaining,1);
});

test('checkpoint restricts every route and distinguishes experiments, increments, repairs and submission',()=>{
  const state=checkpointStates(rules,[])[0];
  const focus={item:'release',goalIds:['G01'],verified:false,blockers:['wrong-format'],
    checkpoint:checkpointFocus(rules[0],['restart'],state)};
  const ctx={activeGoals:['G01','G02'].map(id=>({id,priority:'must'} as GoalRow)),allowedVerifyProfiles:[],focus,
    openFindingKeys:new Set(['wrong-format'])};
  const check=(route:string,outcome='recovery',goalIds=['G01'],checkpoint='release',disproof='Restart loses rows')=>
    parseAndValidateGapResponse(JSON.stringify({
      decision:'next_task',rationale:'establish a reference',
      goalStatuses:ctx.activeGoals.map(g=>({id:g.id,status:'partial',remaining:'needs import',evidence:'missing import'})),
      gaps:[{key:'import',goalIds,summary:'missing import'}],
      nextTask:{title:'Import',goalIds,gapKey:'import',addressesFindings:route==='repair'?['wrong-format']:[],
        milestone:{route,checkpoint,outcome,impact:'Restore saved work after restart',observable:'Reload and compare saved rows'},
        hypothesis:'Rows are dropped',disproof,selectionRationale:'Needed by owner',alternativesDeferred:'After the import',
        specMarkdown:'## Goal\nImport\n## Scope\nParser\n## Done when\nReload restores the table'}
    }),ctx).ok;
  for(const route of ['partial','experiment','prerequisite']){
    assert.equal(check(route),true);
    assert.equal(check(route,'restart'),false);
    assert.equal(check(route,'recovery',['G01','G02']),false);
    assert.equal(check(route,'recovery',['G01'],'second'),false);
    assert.equal(check(route,'unknown'),false);
  }
  assert.equal(check('partial','recovery',['G01'],'release',''),false);
  assert.equal(check('deliver'),false);
  assert.equal(check('independent'),false);
  assert.equal(check('repair','release'),true);
  assert.equal(check('repair','release',['G02']),true);
  assert.equal(check('repair','release',['unknown']),false);
  assert.equal(check('repair','release',['G02'],'second'),false);
  assert.equal(check('repair','recovery',['G02']),false);
  assert.equal(check('submit','release'),false);
  focus.blockers=[];
  assert.equal(check('submit','release'),false);
  focus.checkpoint=checkpointFocus(rules[0],['restart','recovery'],state);
  assert.equal(check('submit','release'),true);
  assert.equal(check('submit','release',['G02']),false);
});

function proposal(route:string,opts:{
  goalIds?:string[];origin?:string;finding?:string;verified?:boolean;
  hypothesis?:string;disproof?:string|null;legacy?:boolean;
}={}){
  const goalIds=opts.goalIds??['G01'];
  const repair=route==='repair', finding=opts.finding??'wrong-format';
  const focus={item:'release',goalIds:['G01'],verified:opts.verified??false,
    blockers:repair?['wrong-format','wrong-label']:[],
    checkpoint:checkpointFocus(rules[0],opts.verified||route==='submit'?rules[0].checkpoint.required:[],checkpointStates(rules,[])[0])};
  const activeGoals=['G01','G02'].map(id=>({id,priority:'must'} as GoalRow));
  return parseAndValidateGapResponse(JSON.stringify({
    decision:'next_task',rationale:'Complete the import reference',
    goalStatuses:activeGoals.map(g=>({id:g.id,status:'partial',remaining:'needs import',evidence:'missing import'})),
    gaps:goalIds.length?[{key:'import',goalIds,summary:'missing import'}]:[],
    nextTask:{title:'Restore imports',goalIds,origin:opts.origin??'goal_gap',gapKey:goalIds.length?'import':finding,
      addressesFindings:repair?[finding]:[],
      milestone:opts.legacy?undefined:{route,checkpoint:'release',outcome:repair||route==='submit'?'release':'restart',
        impact:'Restore saved rows on restart',observable:'Reload and compare saved rows'},
      hypothesis:opts.hypothesis,disproof:opts.disproof===null?undefined:opts.disproof??'Restart loses rows',
      selectionRationale:'Needed by owner',alternativesDeferred:'After the import',
      specMarkdown:'## Goal\nImport\n## Scope\nParser\n## Done when\nReload restores the table'}
  }),{activeGoals,allowedVerifyProfiles:[],focus:opts.legacy?undefined:focus,
      openFindingKeys:new Set(['wrong-format','wrong-label','minor']),
      openFindingKinds:new Map([['wrong-format','code_review'],['wrong-label','art_pass'],['minor','code_review']])});
}

test('checkpoint repairs can clear inherited blockers before and after reference verification',()=>{
  for(const verified of [false,true]){
    const fix={verified,origin:'code_review',hypothesis:'Invalid format discards rows'};
    for(const goalIds of [[],['G02']]){
      assert.equal(proposal('repair',{...fix,goalIds}).ok,true);
      assert.equal(proposal('repair',{...fix,goalIds,origin:'art_pass',finding:'wrong-label'}).ok,true);
      assert.equal(proposal('repair',{...fix,goalIds,finding:'minor'}).ok,false);
      assert.equal(proposal('repair',{...fix,goalIds,finding:'closed'}).ok,false);
      assert.equal(proposal('repair',{...fix,goalIds,origin:'art_pass'}).ok,false);
    }
    assert.equal(proposal('repair',{...fix,goalIds:[],origin:'goal_gap'}).ok,false);
  }
  for(const route of ['partial','experiment','prerequisite','submit']){
    assert.equal(proposal(route,{goalIds:['G02'],hypothesis:'Invalid format discards rows'}).ok,false);
  }
});

test('only checkpoint experiments require a hypothesis, all routes require a decisive check',()=>{
  for(const route of ['prerequisite','partial','repair','submit']){
    assert.equal(proposal(route).ok,true,route);
    assert.equal(proposal(route,{disproof:null}).ok,false,route);
  }
  assert.equal(proposal('experiment').ok,false);
  assert.equal(proposal('experiment',{hypothesis:'Rows are dropped'}).ok,true);
  assert.equal(proposal('experiment',{hypothesis:'Rows are dropped',disproof:null}).ok,false);
  assert.equal(proposal('partial',{legacy:true}).ok,false);
  assert.equal(proposal('partial',{legacy:true,disproof:null}).ok,true);
  assert.equal(proposal('partial',{legacy:true,disproof:null,hypothesis:'Rows are dropped'}).ok,false);
});
