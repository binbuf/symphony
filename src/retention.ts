import { lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import type { SymphonyStore } from './store/index.js';
import { durableDirectory } from './pilot/identity.js';

/** Limit accidental retention. Neither repository files nor arbitrary generated text are safe secret stores. */
export function redact(value:string) {
  return value.replace(/\b(?:sk-[a-zA-Z0-9_-]{20,}|gh[pousr]_[a-zA-Z0-9]{24,}|xox[baprs]-[\w-]{15,})\b/g,'[redacted]')
    .replace(/((?:authorization[:=]\s*bearer\s+|(?:api[_-]?key|access[_-]?token|password|client_secret)["']?\s*[:=]\s*["']?))[^'"\s,}\\]{6,}/gi,'$1[redacted]');
}

/** Only exact, DB-owned output filenames from finished sessions are eligible.
 * Verified evidence and product files have separate lifetimes. */
export function pruneSessionFiles(store:SymphonyStore,root:string,taskSet:string,limits:Config['limits'],now=Date.now()){
  if(!limits.promptRetentionDays && !limits.transcriptRetentionDays)return 0;
  const dir=durableDirectory(root);
  let removed=0;
  for(const s of store.listSessions({taskSet})){
    if(!s.ended_at || s.status==='running' || !/^[\w-]+$/.test(s.id))continue;
    for(const [path,ext,days] of [[s.prompt_path,'.prompt.md',limits.promptRetentionDays],
      [s.log_path,'.log',limits.transcriptRetentionDays],[s.jsonl_path,'.jsonl',limits.transcriptRetentionDays]] as const){
      if(!days || path!==join(dir,s.id+ext) || !(Date.parse(s.ended_at)<now-days*86400000))continue;
      const stat=lstatSync(path,{throwIfNoEntry:false});
      if(stat?.isFile() && stat.nlink===1 && stat.mtimeMs<now-days*86400000){unlinkSync(path);removed++;}
    }
  }
  return removed;
}
