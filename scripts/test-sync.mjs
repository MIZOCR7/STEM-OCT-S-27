/**
 * End-to-end verification of the live Drive index without Google credentials.
 *
 * A mock Drive API (token exchange, files.list with pagination, files.get,
 * changes/startPageToken, changes.list) is installed over `fetch`, then the real
 * sync engine is driven through the same code the Worker runs:
 *
 *   1. initial recursive crawl (root + nested folders, duplicates, PDFs)
 *   2. a photo uploaded *while* the crawl is running is not missed
 *   3. incremental sync: new upload, rename, replacement, deletion
 *   4. a deleted folder removes its photos
 *   5. an expired Changes cursor rebuilds the index without losing photos
 *   6. the index is never rebuilt on every poll (no repeated full listings)
 *
 * Usage: bun run test:sync
 */
import { createSign, generateKeyPairSync } from 'node:crypto';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceAccount = JSON.stringify({
  client_email: 'sync-test@example.invalid',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
});

const failures = [];
let checks = 0;

function check(label, actual, expected) {
  checks += 1;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : `  (got ${JSON.stringify(actual)})`}`);
}

/* ------------------------------------------------------------------ mock Drive */

const FOLDER = 'application/vnd.google-apps.folder';
const ROOT = 'root-folder';
const SUB = 'sub-folder';

const files = new Map();
const changes = [];
const counters = { listFolders: 0, lists: 0, changePages: 0 };
let expireNextChanges = false;
let afterFirstListing = null;

function meta(id, name, parent, mime, md5, modified = '2026-01-01T00:00:00.000Z') {
  return { id, name, mimeType: mime, md5Checksum: md5, modifiedTime: modified, parents: [parent] };
}

function seed(id, name, parent, md5, mime = 'image/jpeg') {
  files.set(id, meta(id, name, parent, mime, md5));
}

function upload(id, name, parent, md5, mime = 'image/jpeg') {
  const file = meta(id, name, parent, mime, md5, new Date().toISOString());
  files.set(id, file);
  changes.push({ fileId: id, file });
}

function remove(id) {
  files.delete(id);
  changes.push({ fileId: id, removed: true });
}

seed('img-a', 'a.jpg', ROOT, 'md5-a');
seed('img-b', 'b.jpg', ROOT, 'md5-b');
seed('img-a-dup', 'a-copy.jpg', ROOT, 'md5-a');
seed('doc-1', 'notes.pdf', ROOT, 'md5-pdf', 'application/pdf');
seed('img-c', 'c.png', SUB, 'md5-c', 'image/png');
seed('img-d', 'd.webp', SUB, 'md5-d', 'image/webp');
files.set(SUB, meta(SUB, 'Trip', ROOT, FOLDER, undefined));

function page(items, url) {
  const size = Number(url.searchParams.get('pageSize')) || 2;
  const offset = Number(url.searchParams.get('pageToken') ?? 0) || 0;
  const slice = items.slice(offset, offset + Math.min(size, 2));
  const end = offset + slice.length;
  return { slice, next: end < items.length ? String(end) : undefined };
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  if (url.hostname === 'oauth2.googleapis.com') {
    return json({ access_token: 'mock-token', expires_in: 3600 });
  }
  if (url.hostname !== 'www.googleapis.com') {
    return new Response('unexpected host', { status: 500 });
  }

  if (url.pathname.endsWith('/changes/startPageToken')) {
    return json({ startPageToken: `tok${changes.length}` });
  }

  if (url.pathname.endsWith('/changes')) {
    counters.changePages += 1;
    if (expireNextChanges) {
      expireNextChanges = false;
      return json({ error: { code: 410, message: 'Page token expired' } }, 410);
    }
    const from = Number((url.searchParams.get('pageToken') ?? 'tok0').replace('tok', '')) || 0;
    const { slice, next } = page(changes.slice(from), url);
    const body = { changes: slice };
    if (next) body.nextPageToken = `tok${from + Number(next)}`;
    else body.newStartPageToken = `tok${changes.length}`;
    return json(body);
  }

  if (url.pathname.endsWith('/files')) {
    counters.lists += 1;
    const q = url.searchParams.get('q') ?? '';
    const parent = q.split("'")[1];
    if (parent === ROOT) {
      counters.listFolders += 1;
      if (afterFirstListing && counters.listFolders === 1) {
        const hook = afterFirstListing;
        afterFirstListing = null;
        hook();
      }
    }
    const items = [...files.values()].filter(
      (file) => file.parents?.[0] === parent && !file.trashed,
    );
    const { slice, next } = page(items, url);
    const body = { files: slice };
    if (next) body.nextPageToken = next;
    return json(body);
  }

  const match = url.pathname.match(/\/files\/([^/]+)$/);
  if (match) {
    const file = files.get(decodeURIComponent(match[1]));
    if (!file) return json({ error: { code: 404 } }, 404);
    return json(file);
  }

  return json({ error: { code: 404, message: url.pathname } }, 404);
};

/* --------------------------------------------------------------- the sync run */

const { drainSync, runSync, syncStatus } = await import('../server/sync.ts');
const { openStore, resetLocalStore } = await import('../server/index-store.ts');

const env = {
  GOOGLE_DRIVE_FOLDER_ID: ROOT,
  GOOGLE_SERVICE_ACCOUNT_JSON: serviceAccount,
  SYNC_BUDGET: '4',
};

resetLocalStore();
const store = openStore(env);

async function photos() {
  return (await store.photos()).map((row) => row.id).sort();
}

console.log('\n1. initial crawl (nested folders, duplicates, non-images, pagination)');
afterFirstListing = () => upload('img-late', 'late.jpg', ROOT, 'md5-late');
let outcome = await drainSync(env);
check('active photos', await photos(), ['img-a', 'img-b', 'img-c', 'img-d', 'img-late']);
check('duplicate content collapsed', (await store.photos()).filter((row) => row.md5 === 'md5-a').length, 1);
check('PDF ignored', (await photos()).includes('doc-1'), false);
check('upload during crawl was not missed', await photos().then((ids) => ids.includes('img-late')), true);
check('initial crawl finished', outcome.crawling, false);
const versionAfterCrawl = await store.version();
check('index version bumped', versionAfterCrawl > 0, true);

console.log('\n2. incremental sync of the Drive Changes feed');
const listsBefore = counters.lists;
upload('img-new', 'new.jpg', ROOT, 'md5-new');
outcome = await runSync(env, { force: true });
check('new upload appears', (await photos()).includes('img-new'), true);
check('existing photos kept', (await photos()).length, 6);
check('no folder re-listing for changes', counters.lists - listsBefore, 0);

const renamed = files.get('img-b');
files.set('img-b', { ...renamed, name: 'b-renamed.jpg' });
changes.push({ fileId: 'img-b', file: files.get('img-b') });
await drainSync(env);
check(
  'rename updates metadata',
  (await store.photos()).find((row) => row.id === 'img-b')?.name,
  'b-renamed.jpg',
);

const versionBeforeReplace = (await store.photos()).find((row) => row.id === 'img-new').version;
files.set('img-new', {
  ...files.get('img-new'),
  md5Checksum: 'md5-new-v2',
  modifiedTime: '2026-02-02T00:00:00.000Z',
});
changes.push({ fileId: 'img-new', file: files.get('img-new') });
await drainSync(env);
const replaced = (await store.photos()).find((row) => row.id === 'img-new');
check('replacement bumps the thumbnail version', replaced.version, versionBeforeReplace + 1);

console.log('\n3. deletions');
remove('img-d');
await drainSync(env);
check('deleted photo removed', (await photos()).includes('img-d'), false);
check('photo count after delete', (await photos()).length, 5);

remove(SUB);
await drainSync(env);
check('deleted folder removes its photos', await photos(), ['img-a', 'img-b', 'img-late', 'img-new']);
check('photo inside deleted folder is gone', (await photos()).includes('img-c'), false);

const moved = files.get('img-a');
files.set('img-a', { ...moved, parents: ['some-other-drive-folder'] });
changes.push({ fileId: 'img-a', file: files.get('img-a') });
await drainSync(env);
check('photo moved out of the folder is removed', (await photos()).includes('img-a'), false);

console.log('\n4. expired Changes cursor');
const beforeExpiry = await photos();
expireNextChanges = true;
await drainSync(env);
check('photos survive the rebuild', (await photos()).sort(), beforeExpiry.sort());
check('rebuild finished', (await syncStatus(env)).syncing, false);

console.log('\n5. freshness guard');
const listsBeforeIdle = counters.lists;
await runSync(env, { force: true });
check('idle changes run does not list folders', counters.lists - listsBeforeIdle, 0);
const status = await syncStatus(env);
check('status reports the active count', status.total, (await photos()).length);
check('status has no error', status.lastError, null);
check('change pages were paginated', counters.changePages > 2, true);

console.log(
  failures.length === 0
    ? `\n  ✓ ${checks} checks passed — live sync works end to end\n`
    : `\n  ✗ ${failures.length} of ${checks} checks failed:\n${failures.map((f) => `    - ${f}`).join('\n')}\n`,
);

process.exit(failures.length === 0 ? 0 : 1);
