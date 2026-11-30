import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

function readBody(req: IncomingMessage): Promise<string | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    req.on('data', (chunk: Uint8Array) => chunks.push(chunk));
    req.on('end', () => {
      resolve(chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

/**
 * Runs the exact same API handler used by the Worker during `vite dev`,
 * so authentication, Drive sync and image proxying can be tested locally.
 */
function devApi(): Plugin {
  return {
    name: 'class-archive-dev-api',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = req.url ?? '/';
        if (!path.startsWith('/api/')) return next();

        try {
          const { handleRequest } = await server.ssrLoadModule('/server/api.ts');
          const fileEnv = loadEnv(server.config.mode, server.config.root, '');
          const origin = `http://${req.headers.host ?? '127.0.0.1:5173'}`;

          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (typeof value === 'string' && key !== 'host' && key !== 'connection') {
              headers.set(key, value);
            }
          }

          const request = new Request(new URL(path, origin), {
            method: req.method,
            headers,
            body: await readBody(req),
          });

          // Node has no waitUntil; background work keeps running on the server.
          const ctx = {
            waitUntil: (task: Promise<unknown>) => {
              void task.catch((error) => console.error('[dev-api:background]', error));
            },
          };

          const response = await handleRequest(
            request,
            {
              ...process.env,
              ...fileEnv,
              NODE_ENV: 'development',
            } as never,
            ctx,
          );

          res.statusCode = response.status;
          response.headers.forEach((value: string, key: string) => res.setHeader(key, value));

          // Stream binary bodies (videos, byte ranges) instead of buffering them.
          if (response.body) {
            const readable = Readable.fromWeb(
              response.body as unknown as import('node:stream/web').ReadableStream,
            );
            readable.on('error', () => res.destroy());
            readable.pipe(res as ServerResponse);
            await new Promise<void>((resolve) => {
              res.on('close', resolve);
              readable.on('end', resolve);
            });
            return;
          }
          res.end();
        } catch (error) {
          console.error('[dev-api]', error);
          if (!res.headersSent) res.setHeader('content-type', 'application/json');
          res.statusCode = 500;
          res.end(JSON.stringify({ error: 'server_error' }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), devApi()],
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: { target: 'es2022', assetsInlineLimit: 0 },
});
