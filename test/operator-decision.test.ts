import { generateKeyPairSync,sign } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryStore } from '../src/store/index.js';

test('signed operator decisions bind purpose, scope, repository, expiry, principal and specific target and consume once',async t=>{
  const {consumeOperatorDecision,operatorMessage}=await import('../src/pilot/operator.js');
  const store=openMemoryStore();
  t.after(()=>store.close());
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'pem',type:'spki'}).toString();
  const now=Date.now();
  const target={repo:'a'.repeat(64),taskSet:'pilot',purpose:'approve' as const,workspace:'w',
    digest:'b'.repeat(64),scope:'G01',criterion:'C1',principal:'owner'};
  const payload={...target,issued:now-10,expires:now+60000,nonce:'c'.repeat(32)};
  const signature=sign(null,operatorMessage(payload),privateKey).toString('base64');
  const proof={payload,signature};
  const consume=(p=proof)=>consumeOperatorDecision(store,target,p,key,now);
  for(const change of [{repo:'different'},{principal:'another'},{digest:'other'},{purpose:'ratify' as const},{purpose:'reject' as const},
      {workspace:'other'},{scope:'G02'},{criterion:'C2'},{taskSet:'other'}]){
    assert.throws(()=>consumeOperatorDecision(store,{...target,...change},proof,key,now),/decision|scope|principal/);
  }
  for(const tick of [now+60000,now-1000]) assert.throws(()=>consumeOperatorDecision(store,target,proof,key,tick),/expir|time/);
  assert.throws(()=>consume({...proof,signature:'bad'}),/signature|decision/);
  assert.throws(()=>store.transaction(()=>{consume();throw new Error('simulated interruption');}),/interruption/);
  consume();
  assert.throws(()=>consume(),/replay|already/);
});
