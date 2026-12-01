export interface D1Result<T> {
  results?: T[];
}

export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run(): Promise<unknown>;
}

/** The small slice of the Cloudflare D1 binding the index needs. */
export interface D1Database {
  prepare(query: string): D1Statement;
  batch(statements: D1Statement[]): Promise<unknown[]>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  GOOGLE_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_DRIVE_FOLDER_ID?: string;
  SESSION_SECRET?: string;
  DEV_FIXTURES?: string;
  DEV_FIXTURE_COUNT?: string;
  NODE_ENV?: string;
  /** D1 index of Drive files (Sites -> Storage -> DB). */
  DB?: D1Database;
  /** Bearer token for external cron pings and Drive push notifications. */
  SYNC_TRIGGER_TOKEN?: string;
  /** How often the folder is re-checked, in seconds. */
  SYNC_INTERVAL_SECONDS?: string;
  /** Drive requests per background sync tick. */
  SYNC_BUDGET?: string;
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

/** Local, procedurally generated tiles used only to exercise the UI in dev. */
export function usingFixtures(env: Env): boolean {
  return env.NODE_ENV === 'development' && env.DEV_FIXTURES === '1';
}

export function isDriveConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_DRIVE_FOLDER_ID && env.GOOGLE_SERVICE_ACCOUNT_JSON);
}

/**
 * Zero-configuration defaults.
 *
 * The class folder is shared as "anyone with the link", so the gallery can run
 * with no environment variables at all — which is exactly what a drag-and-drop
 * deploy (Vercel, a static host behind a function) gives you. Set the variables
 * to point at another folder, or to rotate the signing secret.
 */
export const DEFAULT_DRIVE_FOLDER_ID = '1pvMrpogrYejMANnQXyERJj2DOWCBz0aq';

/** Signs visit cookies and per-file tokens when SESSION_SECRET is not set. */
const FALLBACK_SESSION_SECRET =
  'stem-oct-s-27/default-signing-secret/v1/9f2c4a7e5b8d1063a4c9e7f2b5d8a1c6';

export function normalizeEnv(env: Env): Env {
  return {
    ...env,
    GOOGLE_DRIVE_FOLDER_ID: env.GOOGLE_DRIVE_FOLDER_ID?.trim() || DEFAULT_DRIVE_FOLDER_ID,
    SESSION_SECRET: env.SESSION_SECRET?.trim() || FALLBACK_SESSION_SECRET,
  };
}

export type PhotoSource = 'drive' | 'public' | 'fixtures';

/**
 * The official API is used when a service account is present; otherwise a folder
 * that is shared "anyone with the link" is read through its public listing.
 */
export function photoSource(env: Env): PhotoSource | null {
  if (env.GOOGLE_DRIVE_FOLDER_ID && env.GOOGLE_SERVICE_ACCOUNT_JSON) return 'drive';
  if (env.GOOGLE_DRIVE_FOLDER_ID) return 'public';
  if (usingFixtures(env)) return 'fixtures';
  return null;
}
