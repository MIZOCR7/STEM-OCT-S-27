import type { Photo, PhotoSource, PhotosResponse, SessionState, SyncStatus } from './types';

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...init });
  const type = response.headers.get('content-type') ?? '';
  const data = (type.includes('json') ? await response.json().catch(() => ({})) : {}) as Record<
    string,
    unknown
  >;
  if (!response.ok) {
    throw new ApiError(
      response.status,
      typeof data.error === 'string' ? data.error : 'request_failed',
      typeof data.message === 'string' ? data.message : undefined,
    );
  }
  // A host that only serves the built page answers /api/* with HTML. Say so
  // plainly instead of treating an empty object as a valid archive.
  if (!type.includes('json')) {
    throw new ApiError(
      502,
      'no_api',
      'This address is serving the page without its photo service, so the folder cannot be read.',
    );
  }
  return data as T;
}

export function getSession(): Promise<SessionState> {
  return requestJson<SessionState>('/api/session', { cache: 'no-store' });
}

export async function loadPhotos(
  onProgress?: (loaded: number, total: number) => void,
): Promise<{ photos: Photo[]; source: PhotoSource; version: number; total: number }> {
  const photos: Photo[] = [];
  let cursor: string | null = null;
  let total = 0;
  let source: PhotoSource = 'public';
  let version = 0;

  for (let page = 0; page < 40; page += 1) {
    const query: string = `/api/photos?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const data: PhotosResponse = await requestJson<PhotosResponse>(query, { cache: 'no-store' });
    source = data.source;
    total = data.total;
    version = data.version;
    photos.push(...data.photos);
    onProgress?.(photos.length, total);
    if (!data.nextCursor || data.photos.length === 0) break;
    cursor = data.nextCursor;
  }

  return { photos, source, version, total };
}

export function getSyncStatus(): Promise<SyncStatus> {
  return requestJson<SyncStatus>('/api/status', { cache: 'no-store' });
}

// Flat routes with the id in the query: a host can only be relied on to route a
// single segment after /api, and this shape works on every one of them.
export function photoUrl(photo: Photo, size: 'micro' | 'thumb' | 'medium' | 'large'): string {
  return `/api/img?id=${encodeURIComponent(photo.id)}&size=${size}&v=${photo.v ?? 1}&t=${encodeURIComponent(photo.t)}`;
}

export function videoUrl(photo: Photo): string {
  return `/api/video?id=${encodeURIComponent(photo.id)}&v=${photo.v ?? 1}&t=${encodeURIComponent(photo.t)}`;
}
