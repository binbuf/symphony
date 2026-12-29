import { mkdirSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

/** Start from nothing. Never copy inherited PATH, Node/Git injection options,
 * package configuration, provider credentials or agent sockets into product checks. */
export function childEnvironment(scratch: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = join(scratch, 'home');
  const tmp = join(scratch, 'tmp');
  mkdirSync(scratch, { mode: 0o700 });
  mkdirSync(home);
  mkdirSync(tmp);
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    LANG: 'C.UTF-8', TZ: 'UTC', CI: '1', PATH: dirname(process.execPath),
  };
  if (process.platform === 'win32') {
    const root = Object.entries(source).find(([key]) => key.toLowerCase() === 'systemroot')?.[1];
    if (!root) throw new Error('Missing Windows system root');
    const system = join(root, 'System32');
    Object.assign(env, { SystemRoot: root, WINDIR: root, ComSpec: join(system, 'cmd.exe'),
      PATHEXT: '.COM;.EXE;.BAT;.CMD', APPDATA: home, LOCALAPPDATA: home, PATH: env.PATH + delimiter + system });
  } else env.PATH += ':/usr/bin:/bin';
  return env;
}
