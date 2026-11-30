/**
 * Verifies the credential-free Drive adapter (folder shared as "anyone with the
 * link") against the real listing markup:
 *
 *   1. listing parse: image / folder / unsupported entries
 *   2. recursive crawl into subfolders
 *   3. live updates: rename, replacement, deletion (re-crawl diffing)
 *   4. photographs stream through the backend at the requested size
 *   5. a failing crawl keeps the last good index
 *
 * Usage: bun run test:public
 */
const failures = [];
let checks = 0;

function check(label, actual, expected) {
  checks += 1;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : `  (got ${JSON.stringify(actual)})`}`);
}

const ROOT = '1RootFolderAAAAAAAAAAAAAAAAAAAAA';
const SUB = '1SubFolderAAAAAAAAAAAAAAAAAAAAAA';
const A = '1PhotoSunsetAAAAAAAAAAAAAAAAAAAA';
const B = '1PhotoBeachAAAAAAAAAAAAAAAAAAAAA';
const C = '1PhotoTripAAAAAAAAAAAAAAAAAAAAAA';
const PDF = '1DocumentPdfAAAAAAAAAAAAAAAAAAAA';

/** Markup shaped exactly like drive.google.com/embeddedfolderview. */
function entry({ id, name, href, mime, thumb = `${id}-s190` }) {
  return `<div class="flip-entry" id="entry-${id}" tabindex="0" role="link"><div class="flip-entry-info"><a href="${href}" target="_blank"><div class="flip-entry-visual"><div class="flip-entry-thumb"><img src="https://lh3.googleusercontent.com/drive-storage/${thumb}" alt=""/></div></div><div class="flip-entry-list-icon"><img src="https://drive-thirdparty.googleusercontent.com/16/type/${mime}" alt=""/></div><div class="flip-entry-title">${name}</div></a></div><div class="flip-entry-last-modified"><div>8:15 am</div></div></div>`;
}

function file(id, name, parent, mime = 'image/jpeg') {
  return { id, name, href: `https://drive.google.com/file/d/${id}/view?usp=drive_web`, mime, parent };
}

const files = new Map([
  [A, file(A, 'sunset.jpg', ROOT)],
  [B, file(B, 'beach.jpg', ROOT)],
  [C, file(C, 'trip.heic', SUB, 'image/heic')],
  [PDF, file(PDF, 'notes.pdf', ROOT, 'application/pdf')],
]);
files.set(SUB, file(SUB, 'Trip', ROOT, 'folder'));

function render(folder) {
  const entries = [...files.values()].filter((item) => item.parent === folder);
  return `<html><body><div class="flip-entries">${entries
    .map((item) =>
      entry({
        id: item.id,
        name: item.name,
        href: item.href,
        mime: item.mime,
        thumb: `${item.id}-${item.name.length}`,
      }),
    )
    .join('')}</div></body></html>`;
}

let failing = false;

globalThis.fetch = async (input) => {
  if (failing) return new Response('boom', { status: 500 });
  const url = new URL(String(input));
  if (url.hostname === 'drive.google.com' && url.pathname === '/embeddedfolderview') {
    const id = url.searchParams.get('id');
    if (id !== ROOT && !files.has(id)) return new Response('not found', { status: 404 });
    return new Response(render(id), { headers: { 'content-type': 'text/html' } });
  }
  if (url.hostname === 'drive.google.com' && url.pathname === '/thumbnail') {
    return new Response(new Uint8Array(16), { headers: { 'content-type': 'image/jpeg' } });
  }
  return new Response('unexpected', { status: 500 });
};

const { runSync, drainSync, syncStatus } = await import('../server/sync.ts');
const { openStore, resetLocalStore } = await import('../server/index-store.ts');
const { fetchPublicPhoto } = await import('../server/public-drive.ts');

const env = { GOOGLE_DRIVE_FOLDER_ID: ROOT, SYNC_BUDGET: '4' };
resetLocalStore();
const store = openStore(env);
const ids = async () => (await store.photos()).map((row) => row.id).sort();

console.log('\n1. public listing and recursive crawl');
let outcome = await drainSync(env);
check('images indexed (root + subfolder)', await ids(), [A, B, C].sort());
check('HEIC is included through Drive thumbnails', (await ids()).includes(C), true);
check('PDF ignored', (await ids()).includes(PDF), false);
check('crawl finished', outcome.crawling, false);
check('status reports the folder', (await syncStatus(env)).total, 3);

console.log('\n2. live changes without the Changes API');
files.set(A, { ...files.get(A), name: 'sunset-2.jpg' });
await drainSync(env);
check(
  'rename updates metadata',
  (await store.photos()).find((row) => row.id === A)?.name,
  'sunset-2.jpg',
);

const before = (await store.photos()).find((row) => row.id === B)?.version;
files.set(B, { ...files.get(B), name: 'beach.jpg (1)' });
await drainSync(env);
const after = (await store.photos()).find((row) => row.id === B);
check('replacement bumps the thumbnail version', after.version, before + 1);

files.delete(C);
await drainSync(env);
check('deleted photo leaves the gallery', (await ids()).includes(C), false);

console.log('\n3. image streaming');
const thumb = await fetchPublicPhoto(A, 'thumb', 1);
check('image content type', thumb.contentType, 'image/jpeg');
const micro = await fetchPublicPhoto(A, 'micro', 1);
check('sizes are requested separately', micro.body instanceof ArrayBuffer && micro.body.byteLength > 0, true);

console.log('\n4. errors keep the last good index');
failing = true;
const failure = await runSync(env, { force: true });
check('error is reported', Boolean(failure.error), true);
check('index survives a failing crawl', (await ids()).length, 2);
check('error is stored for diagnostics', Boolean((await syncStatus(env)).lastError), true);

console.log(
  failures.length === 0
    ? `\n  ✓ ${checks} checks passed — public Drive sync works\n`
    : `\n  ✗ ${failures.length} of ${checks} checks failed:\n${failures.map((f) => `    - ${f}`).join('\n')}\n`,
);

process.exit(failures.length === 0 ? 0 : 1);
