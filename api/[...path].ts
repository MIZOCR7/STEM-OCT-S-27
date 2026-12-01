import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { handleRequest } from '../server/api';
import { normalizeEnv, type Env } from '../server/env';

/**
 * Vercel entry point.
 *
 * Vercel serves the built site from `dist/`; this function is the photo service
 * that used to be missing, which is why a deployment reported itself offline.
 * It adapts Vercel's Node request into the same Web `Request` the Cloudflare
 * Worker and `vite dev` already use, so there is exactly one implementation of
 * sessions, Drive sync and image proxying.
 *
 * `/api/session`, `/api/photos`, `/api/img/:id` and `/api/video/:id` all land
 * here through the catch-all route.
 */

/** Everything the API needs is small; only the hooks post anything. */
const MAX_BODY_BYTES = 256 * 1024;

/** Background sync may keep running after the response is flushed, but bounded. */
const BACKGROUND_BUDGET_MS = 20_000;

function readBody(req: IncomingMessage): Promise<Uint8Array | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(chunks.length === 0 ? undefined : Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    // Hop-by-hop headers must not be forwarded to the handler.
    if (key === 'connection' || key === 'keep-alive' || key === 'transfer-encoding') continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

function originOf(req: IncomingMessage): string {
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
  const forwardedHost = String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim();
  const host = forwardedHost || req.headers.host || 'localhost';
  const protocol = forwardedProto || (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');
  return `${protocol}://${host}`;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', originOf(req));

  if (!url.pathname.startsWith('/api/')) {
    res.statusCode = 404;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'not_found' }));
    return;
  }

  const background: Array<Promise<unknown>> = [];
  const ctx = {
    waitUntil: (task: Promise<unknown>) => {
      background.push(task.catch((error) => console.error('[api:background]', error)));
    },
  };

  let response: Response;
  try {
    response = await handleRequest(
      new Request(url, {
        method: req.method,
        headers: requestHeaders(req),
        body: (await readBody(req)) as BodyInit | undefined,
      }),
      normalizeEnv(process.env as Env),
      ctx,
    );
  } catch (error) {
    console.error('[api]', error instanceof Error ? error.message : error);
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'server_error' }));
    return;
  }

  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key === 'set-cookie') return;
    res.setHeader(key, value);
  });
  // Headers folds repeated Set-Cookie values; keep them separate.
  const cookies = response.headers.getSetCookie?.() ?? [];
  if (cookies.length > 0) res.setHeader('set-cookie', cookies);

  if (!response.body || req.method === 'HEAD') {
    res.end();
  } else {
    const stream = Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    await new Promise<void>((resolve) => {
      res.on('finish', resolve);
      res.on('close', resolve);
    });
  }

  // The first visit of a fresh instance schedules a Drive pass; let it finish
  // after the browser already has its response, without holding the function
  // open indefinitely.
  if (background.length > 0) {
    await Promise.race([
      Promise.allSettled(background),
      new Promise((resolve) => setTimeout(resolve, BACKGROUND_BUDGET_MS)),
    ]);
  }
}
