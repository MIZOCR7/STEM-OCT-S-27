import { createSession, hasValidSession, photoToken, safeEqual, sessionCookie } from './auth';
import { DriveError, fetchPhoto, fetchVideo, type PhotoSize } from './drive';
import { normalizeEnv, photoSource, type Env, type ExecutionContext } from './env';
import { fixtureCount, fixturePhotos, fixtureSvg } from './fixtures';
import { openStore } from './index-store';
import { fetchPublicPhoto, fetchPublicVideo } from './public-drive';
import { drainSync, ensureFresh, runSync, syncStatus } from './sync';

const PAGE_SIZE = 600;
const MAX_PAGE_SIZE = 1000;

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
      ...extra,
    },
  });
}

/**
 * A media route answers both shapes: `/api/img/<id>` (Worker, `vite dev`) and
 * `/api/img?id=<id>` — Vercel's file routing only matches one path segment, so
 * the browser uses the query form there.
 */
function mediaId(path: string, prefix: string, url: URL): string {
  if (path === prefix) return url.searchParams.get('id') ?? '';
  return decodeURIComponent(path.slice(prefix.length + 1));
}

function isMediaPath(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * A serverless instance starts with an empty index, and a request may land on
 * one that has not read the folder yet. Rather than refusing a photograph the
 * browser was just given a token for, give the instance one bounded chance to
 * catch up.
 */
async function ensureIndexed(env: Env, id: string): Promise<void> {
  const store = openStore(env);
  if (await store.has(id)) return;
  await Promise.race([
    drainSync(env, 3).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 5_000)),
  ]);
}

function isSecure(request: Request): boolean {
  return new URL(request.url).protocol === 'https:';
}

function bearer(request: Request): string {
  const header = request.headers.get('authorization') ?? '';
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
}

/** Cron pings and Drive push notifications authenticate with a shared token. */
async function hasSyncToken(request: Request, env: Env): Promise<boolean> {
  const expected = env.SYNC_TRIGGER_TOKEN;
  if (!expected) return false;
  const provided = bearer(request) || request.headers.get('x-goog-channel-token') || '';
  if (!provided) return false;
  return safeEqual(provided, expected);
}

export async function handleRequest(
  request: Request,
  rawEnv: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  // A deploy with no variables at all still opens the class folder.
  const env = normalizeEnv(rawEnv);
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const waitUntil = ctx ? (task: Promise<unknown>) => ctx.waitUntil(task) : undefined;

  try {
    // No sign-in: the first visit is given a private, HttpOnly visit token, which
    // every photo request is bound to. Nothing to configure, and no password to
    // share — the link itself is the invitation.
    if (path === '/api/session' && method === 'GET') {
      const source = photoSource(env);
      if (!source) return json({ configured: false, source: null });
      if (!env.SESSION_SECRET) return json({ configured: false, source: null });

      const headers: Record<string, string> = {};
      if (!(await hasValidSession(request, env))) {
        headers['set-cookie'] = sessionCookie(await createSession(env), isSecure(request));
      }
      return json({ configured: true, source }, 200, headers);
    }

    // Google Drive push notifications arrive with the channel token instead of a
    // session; acknowledge them immediately and sync in the background.
    if (path === '/api/drive/hook' && (method === 'POST' || method === 'GET')) {
      if (!(await hasSyncToken(request, env))) return json({ error: 'unauthorized' }, 401);
      const resourceState = request.headers.get('x-goog-resource-state') ?? '';
      const stopped = request.headers.get('x-goog-resource-state') === 'sync';
      if (!stopped && resourceState !== 'sync') {
        const task = runSync(env, { force: true }).catch(() => undefined);
        if (waitUntil) waitUntil(task);
        else void task;
      }
      return json({ ok: true });
    }

    // Token-authenticated trigger for an external cron (the Sites runtime has no
    // cron binding). `?wait=1` runs the slice inline and returns its result.
    if ((path === '/api/sync' || path === '/api/drive/sync') && (method === 'POST' || method === 'GET')) {
      const allowed =
        (await hasSyncToken(request, env)) || (await hasValidSession(request, env));
      if (!allowed) return json({ error: 'unauthorized' }, 401);

      if (url.searchParams.get('wait') === '1') {
        const outcome = await runSync(env, { force: true });
        return json({ ...outcome, ...(await syncStatus(env)) });
      }
      const task = runSync(env, { force: true }).catch(() => undefined);
      if (waitUntil) waitUntil(task);
      else void task;
      return json({ ok: true, scheduled: true });
    }

    // Everything below requires an unlocked session.
    if (!(await hasValidSession(request, env))) {
      return json({ error: 'unauthorized' }, 401);
    }

    if ((path === '/api/photos/status' || path === '/api/status') && method === 'GET') {
      if (photoSource(env) === 'fixtures') {
        const total = fixtureCount(env);
        return json({
          version: 1,
          total,
          syncing: false,
          lastSyncMs: 0,
          lastError: null,
          source: 'fixtures',
        });
      }
      await ensureFresh(env, waitUntil);
      const status = await syncStatus(env);
      return json({ ...status, source: photoSource(env) ?? 'public' });
    }

    if (path === '/api/photos' && method === 'GET') {
      const limit = Math.min(
        MAX_PAGE_SIZE,
        Math.max(1, Number(url.searchParams.get('limit')) || PAGE_SIZE),
      );
      const offset = Math.max(0, Number(url.searchParams.get('cursor')) || 0);

      const fixtures = photoSource(env) === 'fixtures';
      if (!fixtures) {
        // A fresh serverless instance has an empty index and no lease, and its
        // first visitor should not stare at an empty field: read the folder
        // inline once (bounded) before answering. Later requests only schedule
        // the background pass.
        const existing = openStore(env);
        const state = await existing.state();
        const cold = !state.lastSyncMs && !state.startedMs && (await existing.count()) === 0;
        if (cold) {
          await Promise.race([
            drainSync(env, 4).catch(() => undefined),
            new Promise((resolve) => setTimeout(resolve, 8_000)),
          ]);
        } else {
          await ensureFresh(env, waitUntil);
        }
      }
      const store = fixtures ? null : openStore(env);

      const all: Array<{ id: string; w: number; h: number; v?: number; mime?: string }> = fixtures
        ? fixturePhotos(fixtureCount(env))
        : (await store!.photos()).map((row) => ({
            id: row.id,
            w: row.width,
            h: row.height,
            v: row.version,
            mime: row.mime,
          }));

      const slice = all.slice(offset, offset + limit);
      const photos = await Promise.all(
        slice.map(async (photo) => ({
          id: photo.id,
          w: photo.w,
          h: photo.h,
          v: photo.v ?? 1,
          k: photo.mime?.startsWith('video/') ? 'video' : 'image',
          t: await photoToken(env, photo.id),
        })),
      );

      const next = offset + slice.length < all.length ? String(offset + slice.length) : null;
      const state = store ? await store.state() : null;

      return json({
        photos,
        total: all.length,
        nextCursor: next,
        source: fixtures ? 'fixtures' : photoSource(env) ?? 'drive',
        version: state ? Number((await store!.version()) || 0) : 1,
        syncing: state ? state.phase === 'listing' || state.phase === 'changes' : false,
        lastSyncMs: state ? Number(state.lastSyncMs ?? 0) : 0,
      });
    }

    // Videos are streamed as-is (byte ranges included) so playback can start
    // immediately; the same session token and index gate as photographs.
    if (isMediaPath(path, '/api/video') && (method === 'GET' || method === 'HEAD')) {
      const id = mediaId(path, '/api/video', url);
      const token = url.searchParams.get('t') ?? '';
      const expected = await photoToken(env, id);
      if (!safeEqual(token, expected)) return json({ error: 'unauthorized' }, 401);
      if (photoSource(env) === 'fixtures') return json({ error: 'not_found' }, 404);
      await ensureIndexed(env, id);

      const range = request.headers.get('range');
      const media =
        photoSource(env) === 'drive'
          ? await fetchVideo(env, id, range)
          : await fetchPublicVideo(id, range);

      const headers: Record<string, string> = {
        'content-type': media.contentType,
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=3600',
        'content-disposition': 'inline',
        ...SECURITY_HEADERS,
      };
      if (media.contentLength) headers['content-length'] = media.contentLength;
      if (media.contentRange) headers['content-range'] = media.contentRange;

      return new Response(method === 'HEAD' ? null : media.body, {
        status: media.status,
        headers,
      });
    }

    if (isMediaPath(path, '/api/img') && method === 'GET') {
      const id = mediaId(path, '/api/img', url);
      const token = url.searchParams.get('t') ?? '';
      const expected = await photoToken(env, id);
      if (!safeEqual(token, expected)) return json({ error: 'unauthorized' }, 401);

      const requested = url.searchParams.get('size');
      const size: PhotoSize =
        requested === 'large'
          ? 'large'
          : requested === 'medium'
            ? 'medium'
            : requested === 'micro'
              ? 'micro'
              : 'thumb';
      const version = Math.max(1, Number(url.searchParams.get('v')) || 1);

      if (photoSource(env) === 'fixtures') {
        if (!/^fx-\d+$/.test(id)) return json({ error: 'not_found' }, 404);
        return new Response(fixtureSvg(id), {
          headers: {
            'content-type': 'image/svg+xml; charset=utf-8',
            'cache-control': 'private, max-age=86400',
            'content-disposition': 'inline',
            ...SECURITY_HEADERS,
          },
        });
      }

      // The token is an HMAC of the file id, so it already proves this id was
      // issued by the archive and cannot be used to fetch arbitrary Drive ids.
      await ensureIndexed(env, id);

      const publicMode = photoSource(env) !== 'drive';
      const image = publicMode
        ? await fetchPublicPhoto(id, size, version)
        : await fetchPhoto(env, id, size, version);
      return new Response(image.body, {
        headers: {
          'content-type': image.contentType,
          // Public listings have no checksum, so they revalidate sooner.
          'cache-control': publicMode
            ? 'private, max-age=1800'
            : 'private, max-age=604800, immutable',
          'content-disposition': 'inline',
          ...SECURITY_HEADERS,
        },
      });
    }

    return json({ error: 'not_found' }, 404);
  } catch (error) {
    if (error instanceof DriveError) {
      console.error('[drive]', error.message);
      return json({ error: 'drive_error', message: 'The photo library is unavailable right now.' }, error.status);
    }
    console.error('[api]', error instanceof Error ? error.message : error);
    return json({ error: 'server_error' }, 500);
  }
}
