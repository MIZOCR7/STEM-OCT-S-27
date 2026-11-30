import { DriveError } from './drive';

/**
 * Credential-free access to a folder that is shared as "anyone with the link".
 *
 * The Drive web app renders this listing for a folder it can see, and the same
 * thumbnails the folder view uses are publicly readable. There is no API key to
 * configure, so the site works out of the box; the official API (service
 * account) is still used when one is configured, because it reports changes
 * precisely.
 *
 * Only the listing is parsed. Photographs are streamed through the backend, so
 * the page never talks to Drive directly.
 */

const LIST_URL = 'https://drive.google.com/embeddedfolderview?id=';
const THUMB_URL = 'https://drive.google.com/thumbnail?id=';
const DOWNLOAD_URL = 'https://drive.usercontent.google.com/download?id=';
const PIXEL_WIDTHS = { micro: 128, thumb: 320, medium: 1000, large: 1600 } as const;

export type PublicSize = keyof typeof PIXEL_WIDTHS;

export interface PublicEntry {
  id: string;
  name: string;
  mime: string;
  kind: 'image' | 'video' | 'folder' | 'other';
  /** Content token from Drive's own thumbnail URL; changes when the file does. */
  thumb: string;
  modified: string;
}

function decode(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/**
 * One folder's entries. Drive paginates this view for very large folders; the
 * `start` parameter continues it.
 */
export async function listPublicFolder(folderId: string, start = 0): Promise<PublicEntry[]> {
  const safe = folderId.replace(/[^A-Za-z0-9_-]/g, '');
  if (!safe) throw new DriveError('Invalid folder id', 400);

  const url = `${LIST_URL}${encodeURIComponent(safe)}${start > 0 ? `&start=${start}` : ''}`;
  const response = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; ClassArchive/1.0)' },
  });
  if (!response.ok) {
    throw new DriveError(
      `Drive folder is not readable (${response.status})`,
      response.status === 404 ? 404 : 502,
    );
  }
  const html = await response.text();
  if (html.includes('flip-entries-empty')) return [];

  const entries: PublicEntry[] = [];
  for (const block of html.split('<div class="flip-entry"').slice(1)) {
    const id = block.match(/id="entry-([A-Za-z0-9_-]{6,})"/)?.[1];
    if (!id) continue;

    const name = decode(block.match(/class="flip-entry-title">([^<]*)</)?.[1] ?? '');
    const href = block.match(/href="([^"]+)"/)?.[1] ?? '';
    const thumb = block.match(/src="(https:\/\/[^"]*googleusercontent\.com[^"]*)"/)?.[1] ?? '';
    const mime = block.match(/16\/type\/([a-z0-9/+.-]+)"/)?.[1] ?? '';
    const modified = decode(block.match(/flip-entry-last-modified"><div[^>]*>([^<]*)</)?.[1] ?? '');

    const isFolder = href.includes('/drive/folders/') || mime === 'folder';
    const isImage = !isFolder && mime.startsWith('image/');
    const isVideo = !isFolder && mime.startsWith('video/');

    entries.push({
      id,
      name,
      mime,
      kind: isFolder ? 'folder' : isImage ? 'image' : isVideo ? 'video' : 'other',
      thumb,
      modified,
    });
  }

  // A folder page that renders without entries but with a continuation marker is
  // only partially listed; the crawler asks again on its next slice.
  return entries;
}

/** Streams one photograph at the requested resolution. */
export async function fetchPublicPhoto(
  id: string,
  size: PublicSize,
  version = 1,
): Promise<{ body: BodyInit; contentType: string }> {
  if (!/^[A-Za-z0-9_-]{10,120}$/.test(id)) throw new DriveError('Unknown photo', 404);

  const cache = edgeCache();
  // The listing carries no checksum, so the proxy cache is refreshed in the
  // background every half hour in case a file was replaced in place.
  const epoch = Math.floor(Date.now() / 1_800_000);
  const key = new Request(`https://photo-cache.invalid/public/${id}/${version}/${size}/${epoch}`);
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
  const response = await fetch(`${THUMB_URL}${encodeURIComponent(id)}&sz=w${width}`, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; ClassArchive/1.0)' },
  });
  if (!response.ok) {
    throw new DriveError('Photo unavailable', response.status === 404 ? 404 : 502);
  }

  const contentType = response.headers.get('content-type') ?? 'image/jpeg';
  if (!contentType.startsWith('image/')) throw new DriveError('Not an image', 415);

  const buffer = await response.arrayBuffer();
  if (cache) {
    try {
      await cache.put(
        key,
        new Response(buffer, {
          headers: { 'content-type': contentType, 'cache-control': 'public, max-age=1800' },
        }),
      );
    } catch {
      /* edge cache is best-effort */
    }
  }

  return { body: buffer, contentType };
}

/**
 * A video's frames cannot be proxied through the thumbnail endpoint, so the
 * file itself is streamed, one byte range at a time. Nothing is buffered and no
 * Drive URL reaches the browser.
 */
export async function fetchPublicVideo(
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
    'user-agent': 'Mozilla/5.0 (compatible; ClassArchive/1.0)',
  };
  if (range) headers.range = range;

  const response = await fetch(
    `${DOWNLOAD_URL}${encodeURIComponent(id)}&export=download&confirm=t`,
    { headers, redirect: 'follow' },
  );

  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  if (!response.ok && response.status !== 206) {
    throw new DriveError(`Video unavailable (${response.status})`, response.status === 404 ? 404 : 502);
  }
  // Very large files can fall back to a Drive warning page instead of bytes.
  if (contentType.startsWith('text/html')) {
    throw new DriveError('Video is too large for public streaming', 415);
  }

  return {
    body: response.body,
    status: response.status === 206 ? 206 : 200,
    contentType,
    contentLength: response.headers.get('content-length'),
    contentRange: response.headers.get('content-range'),
  };
}

function edgeCache(): Cache | null {
  try {
    const store = (globalThis as { caches?: { default?: Cache } }).caches;
    return store?.default ?? null;
  } catch {
    return null;
  }
}
