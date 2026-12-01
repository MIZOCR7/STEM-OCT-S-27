import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { handleRequest } from './api';
import { normalizeEnv, type Env } from './env';

/**
 * Vercel entry point (bundled to `api/[route].js` by `scripts/build-vercel.mjs`).
 *
 * Vercel serves the built site from `dist/`, so without this function every
 * `/api` request answers with the page itself and the gallery can only show its
 * "not available" screen. The bundle is self-contained on purpose: a function
 * that imports files from outside `api/` depends on the host's bundler, and the
 * host here failed to resolve them.
 *
 * Routing: Vercel matches a single dynamic segment, so the browser calls flat
 * routes (`/api/img?id=…`, `/api/video?id=…`, `/api/status`). The path forms are
 * still accepted, for the Worker and `vite dev`.
 */

/** Everything the API needs is small; only the hooks post anything. */
const MAX_BODY_BYTES = 256 * 1024;

/** Background sync may keep running after the response is flushed, but bounded. */
const BACKGROUND_BUDGET_MS = 20_000;

function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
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
  const local = host.startsWith('localhost') || host.startsWith('127.0.0.1');
  const protocol = forwardedProto || (local ? 'http' : 'https');
  return `${protocol}://${host}`;
}

/** Node 18 has no `Headers.getSetCookie`, so the raw header is the fallback. */
function setCookies(response: Response): string[] {
  const fromHeaders = (response.headers as { getSetCookie?: () => string[] }).getSetCookie?.();
  if (fromHeaders && fromHeaders.length > 0) return fromHeaders;
  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}

async function send(req: IncomingMessage, res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key === 'set-cookie' || key === 'content-length') return;
    res.setHeader(key, value);
  });
  // Headers folds repeated Set-Cookie values; keep them separate.
  const cookies = setCookies(response);
  if (cookies.length > 0) res.setHeader('set-cookie', cookies);

  if (!response.body || req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = Readable.fromWeb(
    response.body as unknown as import('node:stream/web').ReadableStream,
  );
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
  await new Promise<void>((resolve) => {
    res.on('finish', resolve);
    res.on('close', resolve);
  });
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const background: Array<Promise<unknown>> = [];

  try {
    const url = new URL(req.url ?? '/', originOf(req));

    if (!url.pathname.startsWith('/api/')) {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }

    const ctx = {
      waitUntil: (task: Promise<unknown>) => {
        background.push(task.catch((error) => console.error('[api:background]', error)));
      },
    };

    const response = await handleRequest(
      new Request(url.toString(), {
        method: req.method,
        headers: requestHeaders(req),
        body: (await readBody(req)) as BodyInit | undefined,
      }),
      normalizeEnv(process.env as Env),
      ctx,
    );

    await send(req, res, response);
  } catch (error) {
    // Never let the platform answer with a bare 500: the message is what makes a
    // deployment diagnosable from the outside.
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    console.error('[api]', message);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'server_error', message }));
    } else {
      res.end();
    }
    return;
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
