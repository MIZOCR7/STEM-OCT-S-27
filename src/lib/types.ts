export interface Photo {
  id: string;
  w: number;
  h: number;
  /** Thumbnail generation; changes when the file is replaced. */
  v: number;
  t: string;
  /** Videos play in the preview; their atoms use a Drive thumbnail frame. */
  k?: 'image' | 'video';
}

export type PhotoSource = 'drive' | 'public' | 'fixtures';

export interface PhotosResponse {
  photos: Photo[];
  total: number;
  nextCursor: string | null;
  source: PhotoSource;
  version: number;
  syncing: boolean;
  lastSyncMs: number;
}

export interface SyncStatus {
  version: number;
  total: number;
  syncing: boolean;
  lastSyncMs: number;
  lastError: string | null;
  source: PhotoSource;
}

export interface SessionState {
  configured: boolean;
  source: PhotoSource | null;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
