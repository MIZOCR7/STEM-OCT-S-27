import type { Env } from './env';

/**
 * Read-only Google Drive integration.
 *
 * Auth: a service account with the `drive.readonly` scope (never write access).
 * The service account must be a Viewer on the folder — the folder itself never
 * becomes public and no Drive link is ever sent to the browser.
 *
 * Images are streamed through this backend (see /api/img/:id) so originals are
 * not addressable from the client.
 */

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const LINK_TTL_MS = 25 * 60 * 1000;

export const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/jpg']);
export const VIDEO_MIME = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/x-msvideo',
  'video/mpeg',
  'video/3gpp',
]);
export const FOLDER_MIME = 'application/vnd.google-apps.folder';

export const FILE_FIELDS =
  'id,name,mimeType,md5Checksum,size,modifiedTime,trashed,parents,imageMediaMetadata(width,height)';

export type PhotoSize = 'micro' | 'thumb' | 'medium' | 'large';

const PIXEL_WIDTHS: Record<PhotoSize, number> = {
  micro: 128,
  thumb: 320,
  medium: 1000,
  large: 1600,
};

export interface DriveFileMeta {
  id: string;
  name?: string;
  mimeType?: string;
  md5Checksum?: string;
  size?: string;
  modifiedTime?: string;
  trashed?: boolean;
  parents?: string[];
  imageMediaMetadata?: { width?: number; height?: number };
}

const linkCache = new Map<string, { link: string; at: number }>();
let tokenState: { value: string; expires: number } | null = null;

export class DriveError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

function pemToDer(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\\n/g, '\n')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function base64Url(value: string): string {
  let binary = '';
  const bytes = new TextEncoder().encode(value);
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function accessToken(env: Env): Promise<string> {
  if (tokenState && tokenState.expires > Date.now() + 60_000) return tokenState.value;

  let credentials: { client_email?: string; private_key?: string };
  try {
    credentials = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON ?? '{}');
  } catch {
    throw new DriveError('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON');
  }
  if (!credentials.client_email || !credentials.private_key) {
    throw new DriveError('Service account key is missing client_email or private_key');
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(
    JSON.stringify({
      iss: credentials.client_email,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
    }),
  );
  const unsigned = `${header}.${claim}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(credentials.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)),
  );
  let signatureB64 = '';
  for (let i = 0; i < signature.length; i++) signatureB64 += String.fromCharCode(signature[i]);
  signatureB64 = btoa(signatureB64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signatureB64}`,
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new DriveError(`Google token exchange failed (${response.status}) ${detail.slice(0, 200)}`);
  }
  const data = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new DriveError('Google token response did not include a token');
  tokenState = {
    value: data.access_token,
    expires: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
  return data.access_token;
}

async function driveGet(env: Env, path: string, params: Record<string, string>): Promise<unknown> {
  const url = new URL(DRIVE_API + path);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${await accessToken(env)}` },
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new DriveError(
      `Drive request failed (${response.status}) ${detail.slice(0, 200)}`,
      response.status === 404 || response.status === 410 || response.status === 403
        ? response.status
        : 502,
    );
  }
  return response.json();
}

export interface DrivePage {
  items: DriveFileMeta[];
  nextPageToken?: string;
}

/** One page (1000 files) of a folder, subfolders included in the result. */
export async function listFolderPage(
  env: Env,
  folderId: string,
  pageToken?: string,
): Promise<DrivePage> {
  const safe = folderId.replace(/[^A-Za-z0-9_-]/g, '');
  if (!safe) throw new DriveError('Invalid folder id', 400);

  const params: Record<string, string> = {
    q: `'${safe}' in parents and trashed = false`,
    fields: `nextPageToken, files(${FILE_FIELDS})`,
    pageSize: '1000',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
    orderBy: 'createdTime',
  };
  if (pageToken) params.pageToken = pageToken;

  const data = (await driveGet(env, '/files', params)) as {
    files?: DriveFileMeta[];
    nextPageToken?: string;
  };
  return { items: (data.files ?? []).filter((file) => Boolean(file?.id)), nextPageToken: data.nextPageToken };
}

export async function getFileMeta(env: Env, id: string): Promise<DriveFileMeta | null> {
  try {
    const data = (await driveGet(env, `/files/${encodeURIComponent(id)}`, {
      fields: FILE_FIELDS,
      supportsAllDrives: 'true',
    })) as DriveFileMeta;
    return data?.id ? data : null;
  } catch (error) {
    if (error instanceof DriveError && (error.status === 404 || error.status === 403)) return null;
    throw error;
  }
}

/** Streams one video (or one byte range of it) straight from Drive. */
export async function fetchVideo(
  env: Env,
  id: string,
  range: string | null,
): Promise<{
  body: ReadableStream<Uint8Array> | null;
  status: number;
  contentType: string;
  contentLength: string | null;
  contentRange: string | null;
}> {
  if (!/^[A-Za-z0-9_-]{10,120}$/.test(id)) throw new DriveError('Unknown video', 404);

  const headers: Record<string, string> = {
    authorization: `Bearer ${await accessToken(env)}`,
  };
  if (range) headers.range = range;

  const response = await fetch(
    `${DRIVE_API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`,
    { headers },
  );
  if (!response.ok && response.status !== 206) {
    throw new DriveError(`Video unavailable (${response.status})`, response.status === 404 ? 404 : 502);
  }

  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  if (!contentType.startsWith('video/')) throw new DriveError('Not a video', 415);

  return {
    body: response.body,
    status: response.status === 206 ? 206 : 200,
    contentType,
    contentLength: response.headers.get('content-length'),
    contentRange: response.headers.get('content-range'),
  };
}

export async function getStartPageToken(env: Env): Promise<string> {
  const data = (await driveGet(env, '/changes/startPageToken', {
    fields: 'startPageToken',
    supportsAllDrives: 'true',
  })) as { startPageToken?: string };
  if (!data.startPageToken) throw new DriveError('Drive did not return a start page token');
  return data.startPageToken;
}

export interface DriveChange {
  fileId: string;
  removed?: boolean;
  file?: DriveFileMeta;
}

export interface ChangePage {
  items: DriveChange[];
  nextPageToken?: string;
  newStartPageToken?: string;
}

/** The Drive Changes feed: everything that changed since the stored token. */
export async function listChanges(env: Env, pageToken: string): Promise<ChangePage> {
  const data = (await driveGet(env, '/changes', {
    pageToken,
    pageSize: '1000',
    fields: `nextPageToken, newStartPageToken, changes(fileId, removed, file(${FILE_FIELDS}))`,
    includeRemoved: 'true',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
    restrictToMyDrive: 'false',
  })) as {
    changes?: DriveChange[];
    nextPageToken?: string;
    newStartPageToken?: string;
  };
  return {
    items: (data.changes ?? []).filter((change) => Boolean(change?.fileId)),
    nextPageToken: data.nextPageToken,
    newStartPageToken: data.newStartPageToken,
  };
}

function sizedThumbnail(link: string, width: number): string {
  const match = link.match(/=[swh]\d+(-[a-z]+)*$/);
  if (match?.index !== undefined) return `${link.slice(0, match.index)}=w${width}`;
  return link.includes('=') ? link : `${link}=w${width}`;
}

async function thumbnailLink(env: Env, id: string): Promise<string | null> {
  const cached = linkCache.get(id);
  if (cached && Date.now() - cached.at < LINK_TTL_MS) return cached.link;

  try {
    const data = (await driveGet(env, `/files/${encodeURIComponent(id)}`, {
      fields: 'id,thumbnailLink',
      supportsAllDrives: 'true',
    })) as { thumbnailLink?: string };
    if (!data.thumbnailLink) return null;
    linkCache.set(id, { link: data.thumbnailLink, at: Date.now() });
    return data.thumbnailLink;
  } catch {
    return null;
  }
}

/** Drops a file's cached thumbnail link (used when the file is replaced). */
export function forgetPhoto(id: string): void {
  linkCache.delete(id);
}

async function edgeCache(): Promise<Cache | null> {
  try {
    const store = (globalThis as { caches?: { default?: Cache } }).caches;
    return store?.default ?? null;
  } catch {
    return null;
  }
}

/** Streams only the requested resolution. Cached at the edge, never public. */
export async function fetchPhoto(
  env: Env,
  id: string,
  size: PhotoSize,
  version = 1,
): Promise<{ body: BodyInit; contentType: string }> {
  if (!/^[A-Za-z0-9_-]{10,120}$/.test(id)) throw new DriveError('Unknown photo', 404);

  const cache = await edgeCache();
  const key = new Request(`https://photo-cache.invalid/${id}/${version}/${size}`);
  if (cache) {
    const hit = await cache.match(key);
    if (hit) {
      return {
        body: await hit.arrayBuffer(),
        contentType: hit.headers.get('content-type') ?? 'image/jpeg',
      };
    }
  }

  const width = PIXEL_WIDTHS[size];
  const link = await thumbnailLink(env, id);
  let upstream: Response | null = null;

  if (link) {
    upstream = await fetch(sizedThumbnail(link, width), { cf: { cacheTtl: 3600 } } as RequestInit);
  }
  if (!upstream || !upstream.ok) {
    upstream = await fetch(`${DRIVE_API}/files/${encodeURIComponent(id)}?alt=media`, {
      headers: { authorization: `Bearer ${await accessToken(env)}` },
    });
  }
  if (!upstream.ok || !upstream.body) {
    throw new DriveError(`Photo unavailable (${upstream.status})`, upstream.status === 404 ? 404 : 502);
  }

  const contentType = upstream.headers.get('content-type') ?? 'image/jpeg';
  if (!contentType.startsWith('image/')) throw new DriveError('Not an image', 415);

  const buffer = await upstream.arrayBuffer();
  if (cache) {
    try {
      await cache.put(
        key,
        new Response(buffer, {
          headers: { 'content-type': contentType, 'cache-control': 'public, max-age=604800' },
        }),
      );
    } catch {
      /* edge cache is best-effort */
    }
  }

  return { body: buffer, contentType };
}
