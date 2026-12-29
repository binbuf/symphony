import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { durableDirectory } from './identity.js';
import type { PilotWorkspace } from './workspace.js';

export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const limit = 32 * 1024 * 1024;

export function localFile(root: string, name: string) {
  if (!name || name.split('/').some(s => !s || /[\x00-\x1f\\:*?"<>|]|[ .]$/.test(s) ||
      /^(?:\.git|\.symphony|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s))) {
    throw new Error('Invalid artifact path');
  }
  const file = join(root,name);
  durableDirectory(dirname(file));
  return file;
}

function sourceFile(file:string, maxBytes:number, consume:(chunk:Buffer)=>void) {
  const before = lstatSync(file);
  if (!before.isFile() || before.nlink !== 1) throw new Error('Expected single regular file');
  if (before.size <= 0 || before.size > maxBytes) throw new Error('Invalid artifact size');
  const fd = openSync(file,'r');
  try {
    const same = (s:typeof before) => s.isFile() && before.dev === s.dev && before.ino === s.ino &&
      before.size === s.size && before.mtimeMs === s.mtimeMs && before.ctimeMs === s.ctimeMs && s.nlink === 1;
    if (!same(fstatSync(fd))) throw new Error('File changed before copy');
    const buffer = Buffer.alloc(65536);
    for(let left=before.size;left>0;){
      const n = readSync(fd,buffer,0,Math.min(buffer.length,left),null);
      if(!n) throw new Error('Incomplete copy');
      consume(buffer.subarray(0,n));
      left -= n;
    }
    if (!same(fstatSync(fd)) || !same(lstatSync(file))) throw new Error('File changed during copy');
  } finally { closeSync(fd); }
}

export function readRegular(root:string,name:string,maxBytes=limit) {
  const chunks:Buffer[] = [];
  sourceFile(localFile(root,name),Math.min(maxBytes,limit),chunk=>chunks.push(Buffer.from(chunk)));
  return Buffer.concat(chunks);
}

export function readBlob(w:PilotWorkspace,sha:string) {
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('Invalid evidence digest');
  const bytes = readRegular(w.layout.evidence,sha);
  if (digest(bytes)!==sha) throw new Error('Evidence digest mismatch');
  return bytes;
}

type PublishOptions = { rename?:typeof renameSync; maxBytes?:number };
function publish(w:PilotWorkspace, copy:(append:(data:Buffer)=>void)=>void, opts:PublishOptions) {
  const root = w.layout.evidence;
  const tmp = '.stage-' + randomUUID();
  const file = localFile(root,tmp);
  const fd = openSync(file,'wx',0o600);
  let moved = false;
  try {
    let size = 0;
    const hash = createHash('sha256');
    try {
      copy(data=>{
        size += data.length;
        if (size>limit) throw new Error('Excessive evidence size');
        hash.update(data);
        writeFileSync(fd,data);
      });
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const sha = hash.digest('hex');
    const staged = readRegular(root,tmp);
    if (staged.length!==size || digest(staged)!==sha) throw new Error('Invalid staged digest');
    const target = localFile(root,sha);
    if (!lstatSync(target,{throwIfNoEntry:false})) {
      (opts.rename ?? renameSync)(file,target);
      moved = true;
    }
    readBlob(w,sha);
    return sha;
  } finally {
    if (!moved && existsSync(file)) unlinkSync(file);
  }
}

export function admitFile(w:PilotWorkspace,root:string,name:string,opts:PublishOptions={}) {
  return publish(w,append=>sourceFile(localFile(root,name),Math.min(opts.maxBytes ?? limit,limit),append),opts);
}

export function saveBlob(w:PilotWorkspace,bytes:Buffer) {
  return publish(w,append=>append(bytes),{});
}
