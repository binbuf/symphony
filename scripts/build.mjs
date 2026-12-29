/* Bundle Symphony v2 with esbuild into dist/ (zero node_modules drop-in install). */
import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const stubDevtools = {
  name: 'stub-react-devtools-core',
  setup(b) {
    b.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: 'react-devtools-core', namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default {}; export const connectToDevTools = () => {};', loader: 'js' }));
  },
};

await build({
  entryPoints: { cli: join(root, 'src', 'cli.ts') },
  outdir: dist,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  packages: 'bundle',
  sourcemap: false,
  logLevel: 'info',
  banner: { js: "import { createRequire as __symphonyCreateRequire } from 'node:module'; const require = __symphonyCreateRequire(import.meta.url);" },
  external: ['node:*'],
  plugins: [stubDevtools],
});

await build({
  entryPoints: [join(root, 'src', 'providers', 'fake-agent.ts')],
  outfile: join(dist, 'fake-agent.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  logLevel: 'info',
  external: ['node:*'],
});

// Copy prompt templates into dist/prompts so the bundled CLI can read them at runtime.
const from = join(root, 'src', 'prompts');
const to = join(dist, 'prompts');
cpSync(join(root,'scripts','confirmation.mjs'),join(dist,'confirmation.mjs'));
cpSync(join(root,'src','pilot','ContainedNode.cs'),join(dist,'ContainedNode.cs'));
mkdirSync(to, { recursive: true });
if (existsSync(from)) {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isFile()) cpSync(join(from, entry.name), join(to, entry.name));
  }
}
console.log('built dist/ (bundled cli.js + fake-agent.js + prompts)');
