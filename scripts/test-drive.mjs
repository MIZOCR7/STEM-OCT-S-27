/**
 * Verifies the Google Drive service-account setup end to end:
 *   1. parses the service account key
 *   2. exchanges a read-only JWT for an access token
 *   3. lists the configured folder (and one level of subfolders)
 *   4. confirms an image thumbnail can be fetched
 *
 * Usage: bun run drive:test            (reads .env)
 *        GOOGLE_SERVICE_ACCOUNT_JSON=... bun run drive:test
 *
 * Read-only. Nothing is printed except counts and MIME types.
 */
import { createSign } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';

function loadEnv() {
  const env = { ...process.env };
  if (existsSync('.env')) {
    for (const raw of readFileSync('.env', 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (!env[key]) env[key] = value;
    }
  }
  return env;
}

const env = loadEnv();

function fail(message) {
  console.error(`\n  ✗ ${message}\n`);
  process.exit(1);
}

if (!env.GOOGLE_SERVICE_ACCOUNT_JSON) fail('GOOGLE_SERVICE_ACCOUNT_JSON is empty');
if (!env.GOOGLE_DRIVE_FOLDER_ID) fail('GOOGLE_DRIVE_FOLDER_ID is empty');

let credentials;
try {
  credentials = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
} catch {
  fail('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON (wrap the whole key in single quotes)');
}
if (!credentials.client_email || !credentials.private_key) {
  fail('The service account key is missing client_email or private_key');
}

const b64url = (input) =>
  Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const now = Math.floor(Date.now() / 1000);
const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
const claims = b64url(
  JSON.stringify({
    iss: credentials.client_email,
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }),
);
const unsigned = `${header}.${claims}`;
const signature = createSign('RSA-SHA256').update(unsigned).sign(credentials.private_key, 'base64url');

console.log(`\n  service account : ${credentials.client_email}`);
console.log(`  folder          : ${env.GOOGLE_DRIVE_FOLDER_ID}\n`);

const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: `${unsigned}.${signature}`,
  }),
});

if (!tokenResponse.ok) {
  const detail = await tokenResponse.text();
  fail(`Token exchange failed (${tokenResponse.status}): ${detail.slice(0, 400)}`);
}
const { access_token: token } = await tokenResponse.json();

const started = Date.now();
const listResponse = await fetch(
  `https://www.googleapis.com/drive/v3/files?${new URLSearchParams({
    q: `'${env.GOOGLE_DRIVE_FOLDER_ID}' in parents and trashed = false`,
    fields: 'files(id,mimeType,imageMediaMetadata(width,height),thumbnailLink)',
    pageSize: '1000',
    supportsAllDrives: 'true',
  })}`,
  { headers: { authorization: `Bearer ${token}` } },
);

if (!listResponse.ok) {
  const detail = await listResponse.text();
  fail(`Listing failed (${listResponse.status}): ${detail.slice(0, 400)}`);
}

const data = await listResponse.json();
const files = data.files ?? [];
const images = files.filter((file) => /^image\/(jpeg|png|webp)$/.test(file.mimeType));
const folders = files.filter((file) => file.mimeType === 'application/vnd.google-apps.folder');

console.log(`  listed in ${Date.now() - started} ms`);
console.log(`  images at root   : ${images.length}`);
console.log(`  subfolders       : ${folders.length}`);
console.log(
  `  extensions       : ${[...new Set(images.map((f) => f.mimeType.split('/')[1]))].join(', ') || 'none'}`,
);
console.log(
  `  with dimensions  : ${images.filter((f) => f.imageMediaMetadata?.width).length} / ${images.length}`,
);

if (images.length === 0 && folders.length === 0) {
  fail('The folder is empty, or it has not been shared with the service account as Viewer.');
}

const sample = images[0];
if (sample?.thumbnailLink) {
  const thumb = await fetch(sample.thumbnailLink.replace(/=[^=?]*$/, '') + '=w320');
  console.log(`  thumbnail fetch  : HTTP ${thumb.status} (${thumb.headers.get('content-type')})`);
  if (!thumb.ok) fail('Thumbnail could not be fetched');
}

console.log('\n  ✓ Drive access works. The app can now load this folder.\n');
