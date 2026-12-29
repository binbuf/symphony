import { createPublicKey,verify } from 'node:crypto';
import { readFileSync,realpathSync,statSync } from 'node:fs';
import { isAbsolute,relative,sep } from 'node:path';
import { z } from 'zod';
import { controlJson } from '../control-response.js';
import type { Paths } from '../paths.js';
import type { SymphonyStore } from '../store/index.js';
import { UsageError } from '../util.js';
import { digest } from './evidence.js';
import { durableDirectory } from './identity.js';

const string=z.string().min(1).max(256);
const hash=z.string().regex(/^[0-9a-f]{64}$/);
const targetSchema=z.strictObject({repo:hash,taskSet:string,purpose:z.enum(['approve','ratify','reject']),
  workspace:string,digest:hash,scope:string,criterion:string,principal:string});
const payloadSchema=targetSchema.extend({issued:z.number().int().positive(),expires:z.number().int().positive(),
  nonce:z.string().regex(/^[0-9a-f]{32}$/)});
const proofSchema=z.strictObject({payload:payloadSchema,signature:z.string().regex(/^[a-zA-Z0-9+/]{86}==$/)});
export type DecisionTarget=z.infer<typeof targetSchema>;

function requireValid(ok:unknown,msg:string):asserts ok {
  if(!ok) throw new UsageError('Operator decision '+msg,4);
}

/** Versioned detached signature. Array ordering and epoch milliseconds are part of the wire format. */
export function operatorMessage(p:z.infer<typeof payloadSchema>){
  return Buffer.from(JSON.stringify(['symphony.operator.v1',p.repo,p.taskSet,p.purpose,p.workspace,
    p.digest,p.scope,p.criterion,p.principal,p.issued,p.expires,p.nonce]),'utf8');
}

export function consumeOperatorDecision(store:SymphonyStore,target:DecisionTarget,proof:unknown,key:string,now=Date.now()){
  const parsed=proofSchema.safeParse(proof);
  requireValid(parsed.success,'invalid payload or signature');
  const {payload:p,signature}=parsed.data;
  for(const field of Object.keys(targetSchema.shape) as Array<keyof DecisionTarget>)
    requireValid(target[field]===p[field],'scope mismatch on '+field);
  requireValid(p.issued<=now && now<p.expires && p.expires-p.issued<=15*60000,'expired or invalid time window');
  requireValid(key.trim().startsWith('-----BEGIN PUBLIC KEY-----'),'requires a public key');
  const verifier=createPublicKey(key);
  const bytes=operatorMessage(p);
  requireValid(verifier.asymmetricKeyType==='ed25519' && verify(null,bytes,verifier,Buffer.from(signature,'base64')),
    'invalid signature');
  const fingerprint=digest(verifier.export({type:'spki',format:'der'}));
  const saved=store.db.prepare('INSERT OR IGNORE INTO operator_decisions(nonce,key_id,target,payload,signature,consumed_at) VALUES(?,?,?,?,?,?)')
    .run(p.nonce,fingerprint,p.digest,bytes.toString('utf8'),signature,now);
  requireValid(saved.changes===1,'replay refused');
}

function externalFile(paths:Paths,file:string|undefined){
  requireValid(file && isAbsolute(file),'requires an absolute external file');
  const resolved=realpathSync.native(file);
  for(const root of [paths.root,paths.workspacesDir]){
    const diff=relative(durableDirectory(root),resolved);
    requireValid(isAbsolute(diff) || diff.startsWith('..'+sep),'files must be outside project and workspace roots');
  }
  const stat=statSync(resolved);
  requireValid(stat.isFile() && stat.size<=32768,'invalid file');
  return readFileSync(resolved,'utf8');
}

export function operatorKeys(paths:Paths) {
  const raw=externalFile(paths,process.env.SYMPHONY_OPERATOR_KEYS);
  const keys=z.record(string,string).safeParse(controlJson(raw));
  requireValid(keys.success && Object.keys(keys.data).length>0,'missing public key registry');
  for(const key of Object.values(keys.data)){
    requireValid(key.trim().startsWith('-----BEGIN PUBLIC KEY-----') &&
      createPublicKey(key).asymmetricKeyType==='ed25519','invalid registry key');
  }
  return {keys:keys.data,hash:digest(raw)};
}

export function verifyOperatorFile(paths:Paths,store:SymphonyStore,target:DecisionTarget,contractHash:string,file?:string){
  const {keys,hash}=operatorKeys(paths);
  const manifest=store.db.prepare('SELECT manifest FROM pilot_contracts WHERE task_set=? AND digest=?')
    .get(target.taskSet,contractHash)?.manifest;
  requireValid(typeof manifest==='string' && digest(manifest)===contractHash && JSON.parse(manifest).binding.keys===hash,
    'public key registry changed');
  requireValid(Object.hasOwn(keys,target.principal),'unknown principal');
  consumeOperatorDecision(store,target,controlJson(externalFile(paths,file)),keys[target.principal]);
}
