import { build } from 'esbuild';

// Bundles the API worker into a single ESM module that Freebuff Sites can host.
await build({
  entryPoints: ['worker/index.ts'],
  outfile: 'dist-worker/index.js',
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  mainFields: ['module', 'main'],
  conditions: ['worker', 'browser'],
  legalComments: 'none',
  logLevel: 'info',
});
