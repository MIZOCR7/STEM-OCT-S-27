import { build } from 'esbuild';

/**
 * Bundles the Vercel function into a single self-contained file.
 *
 * Vercel runs whatever sits in `api/` as a function. A TypeScript entry that
 * imports `../server/*` depends on the host's own bundler resolving files
 * outside `api/`, and on the live deploy that failed: the function was
 * reachable but died during invocation. This emits one plain file with no
 * imports left to resolve.
 */
await build({
  entryPoints: ['server/vercel.ts'],
  outfile: 'api/[route].js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  mainFields: ['module', 'main'],
  legalComments: 'none',
  logLevel: 'info',
});
