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
  assert.equal(check('repair','release',['G02']),false);
  assert.equal(check('submit','release'),false);
  focus.blockers=[];
  assert.equal(check('submit','release'),false);
  focus.checkpoint=checkpointFocus(rules[0],['restart','recovery'],state);
  assert.equal(check('submit','release'),true);
});
