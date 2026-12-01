import { build } from 'esbuild';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Exercises the deployed Vercel function exactly as Vercel will run it: the
 * bundled file from `api/`, called with a Node request/response pair, and — on
 * purpose — no environment variables at all, because a drag-and-drop deploy has
 * none.
 */

await build({
  entryPoints: ['server/vercel.ts'],
  outfile: 'api/[route].js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
});

const bundlePath = path.resolve('api/[route].js');
const bundle = readFileSync(bundlePath, 'utf8');

let checks = 0;
let failures = 0;
const check = (name, ok, detail = '') => {
  checks += 1;
  if (ok) console.log(`  ok   ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

check(
  'the function is one self-contained file',
  !/from\s+"\.\.?\//.test(bundle) && !/require\("\.\.?\//.test(bundle),
  'still imports a relative file, which the host has to resolve',
);
check('the function has a default export', /export\s*\{[^}]*handler as default/.test(bundle) || /export default/.test(bundle), '');

// Zero configuration on purpose.
delete process.env.GOOGLE_DRIVE_FOLDER_ID;
delete process.env.SESSION_SECRET;
delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
delete process.env.DEV_FIXTURES;
process.env.NODE_ENV = 'production';

const { default: handler } = await import(pathToFileURL(bundlePath).href);

const server = http.createServer((req, res) => {
  handler(req, res).catch((error) => {
    if (!res.headersSent) res.statusCode = 500;
    res.end(String(error));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  const session = await fetch(`${base}/api/session`);
  const sessionBody = await session.json();
  const cookies = session.headers.getSetCookie?.() ?? [];
  const cookie = (cookies[0] ?? session.headers.get('set-cookie') ?? '').split(';')[0];

  check('session answers 200', session.status === 200, `status ${session.status}`);
  check('zero-config deploy reaches the folder', sessionBody.configured === true, JSON.stringify(sessionBody));
  check('session comes from the public listing', sessionBody.source === 'public', String(sessionBody.source));
  check('visit cookie is set', /memories_session=v1\./.test(cookie), cookie.slice(0, 40));

  const photos = await fetch(`${base}/api/photos?limit=100`, { headers: { cookie } });
  const body = await photos.json();
  const list = Array.isArray(body.photos) ? body.photos : [];

  check('photos answer 200', photos.status === 200, `status ${photos.status}`);
  check('the first request already has the folder', list.length > 0, `total ${body.total}`);
  check('every photo carries a media token', list.every((p) => typeof p.t === 'string' && p.t.length > 10), '');
  check('photos are tagged image or video', list.every((p) => p.k === 'image' || p.k === 'video'), '');

  const first = list[0];
  if (first) {
    // The flat route the browser actually uses on Vercel.
    const image = await fetch(`${base}/api/img?id=${first.id}&size=thumb&v=1&t=${first.t}`, { headers: { cookie } });
    const bytes = (await image.arrayBuffer()).byteLength;
    check('a photo is proxied as an image', image.status === 200 && /^image\//.test(image.headers.get('content-type') ?? ''), `${image.status} ${image.headers.get('content-type')}`);
    check('the proxied photo has bytes', bytes > 500, `${bytes} bytes`);
    check('the photo is not cacheable by shared hosts', /private/.test(image.headers.get('cache-control') ?? ''), image.headers.get('cache-control') ?? '');

    // The path route still works, for the Worker and `vite dev`.
    const legacy = await fetch(`${base}/api/img/${first.id}?size=thumb&v=1&t=${first.t}`, { headers: { cookie } });
    check('the path form still serves the same photo', legacy.status === 200, `status ${legacy.status}`);

    const forged = await fetch(`${base}/api/img?id=${first.id}&size=thumb&t=forged`, { headers: { cookie } });
    check('a forged media token is refused', forged.status === 401, `status ${forged.status}`);
  }

  const status = await fetch(`${base}/api/status`, { headers: { cookie } });
  const statusBody = await status.json();
  check('the flat status route answers', status.status === 200 && typeof statusBody.total === 'number', `status ${status.status}`);

  const anonymous = await fetch(`${base}/api/photos`);
  check('photos refuse a request without the visit cookie', anonymous.status === 401, `status ${anonymous.status}`);

  const missing = await fetch(`${base}/api/nothing`, { headers: { cookie } });
  check('unknown routes answer JSON 404', missing.status === 404 && (missing.headers.get('content-type') ?? '').includes('json'), `status ${missing.status}`);
} finally {
  server.close();
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) process.exitCode = 1;
