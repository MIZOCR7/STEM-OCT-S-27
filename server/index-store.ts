import type { D1Database, Env } from './env';

/**
 * The Drive file index.
 *
 * Every file the gallery shows lives here, keyed by its Drive file id, with the
 * metadata needed to detect changes: md5, modification time, parent folder and a
 * per-photo version that busts thumbnail caches when a file is replaced.
 *
 * Cloudflare D1 (binding `DB`) is used when available; in `vite dev` the index
 * lives in the isolate's memory so the same code path runs locally.
 */

export interface PhotoRow {
  id: string;
  name: string;
  mime: string;
  md5: string | null;
  width: number;
  height: number;
  modifiedMs: number;
  /** Bumped whenever the bytes or modification time change. */
  version: number;
  firstSeenMs: number;
  parent: string;
}

interface RawRow {
  id: string;
  name: string;
  mime: string;
  md5: string | null;
  width: number;
  height: number;
  modified_ms: number;
  version: number;
  first_seen_ms: number;
  parent: string;
}

export type SyncState = Record<string, string>;

export interface IndexStore {
  readonly kind: 'd1' | 'memory';
  photos(): Promise<PhotoRow[]>;
  has(id: string): Promise<boolean>;
  count(): Promise<number>;
  upsert(rows: PhotoRow[], run: string): Promise<void>;
  markDeleted(ids: string[]): Promise<void>;
  deleteChildren(parents: string[]): Promise<void>;
  pruneRun(run: string): Promise<void>;
  folders(): Promise<Set<string>>;
  addFolders(ids: string[]): Promise<void>;
  removeFolders(ids: string[]): Promise<void>;
  state(): Promise<SyncState>;
  setState(patch: SyncState): Promise<void>;
  version(): Promise<number>;
  bumpVersion(): Promise<number>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT '',
    md5 TEXT,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    modified_ms INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    first_seen_ms INTEGER NOT NULL DEFAULT 0,
    parent TEXT NOT NULL DEFAULT '',
    seen_run TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS photos_active ON photos (deleted, first_seen_ms)`,
  `CREATE INDEX IF NOT EXISTS photos_parent ON photos (parent)`,
  `CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
];

const UPSERT = `INSERT INTO photos
  (id, name, mime, md5, width, height, modified_ms, version, first_seen_ms, parent, seen_run, deleted)
  VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    mime = excluded.mime,
    width = excluded.width,
    height = excluded.height,
    parent = excluded.parent,
    seen_run = excluded.seen_run,
    deleted = 0,
    modified_ms = excluded.modified_ms,
    version = CASE
      WHEN COALESCE(photos.md5, '') = COALESCE(excluded.md5, '')
       AND photos.modified_ms = excluded.modified_ms
      THEN photos.version
      ELSE photos.version + 1
    END,
    md5 = excluded.md5`;

/** Removes duplicate uploads (same bytes) so a file stored twice shows once. */
function dedupe(rows: PhotoRow[]): PhotoRow[] {
  const seen = new Set<string>();
  const out: PhotoRow[] = [];
  for (const row of rows) {
    const key = row.md5 ? `md5:${row.md5}` : `id:${row.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

class D1Store implements IndexStore {
  readonly kind = 'd1' as const;
  private ready: Promise<void> | null = null;

  constructor(private readonly db: D1Database) {}

  private schema(): Promise<void> {
    if (!this.ready) {
      this.ready = this.db
        .batch(SCHEMA.map((sql) => this.db.prepare(sql)))
        .then(() => undefined)
        .catch((error) => {
          this.ready = null;
          throw error;
        });
    }
    return this.ready;
  }

  async photos(): Promise<PhotoRow[]> {
    await this.schema();
    const { results } = await this.db
      .prepare(
        `SELECT id, name, mime, md5, width, height, modified_ms, version, first_seen_ms, parent
         FROM photos WHERE deleted = 0 ORDER BY first_seen_ms ASC, id ASC`,
      )
      .all<RawRow>();
    return dedupe(
      (results ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        mime: row.mime,
        md5: row.md5,
        width: Number(row.width) || 0,
        height: Number(row.height) || 0,
        modifiedMs: Number(row.modified_ms) || 0,
        version: Number(row.version) || 1,
        firstSeenMs: Number(row.first_seen_ms) || 0,
        parent: row.parent,
      })),
    );
  }

  async has(id: string): Promise<boolean> {
    await this.schema();
    const row = await this.db
      .prepare('SELECT 1 AS ok FROM photos WHERE id = ? AND deleted = 0')
      .bind(id)
      .first<{ ok: number }>();
    return Boolean(row?.ok);
  }

  async count(): Promise<number> {
    await this.schema();
    // Matches `photos()`: the same bytes uploaded twice count once.
    const row = await this.db
      .prepare(
        `SELECT COUNT(DISTINCT COALESCE(NULLIF(md5, ''), 'id:' || id)) AS n
         FROM photos WHERE deleted = 0`,
      )
      .first<{ n: number }>();
    return Number(row?.n) || 0;
  }

  async upsert(rows: PhotoRow[], run: string): Promise<void> {
    if (rows.length === 0) return;
    await this.schema();
    for (const group of chunks(rows, 32)) {
      await this.db.batch(
        group.map((row) =>
          this.db
            .prepare(UPSERT)
            .bind(
              row.id,
              row.name,
              row.mime,
              row.md5,
              row.width,
              row.height,
              row.modifiedMs,
              row.firstSeenMs,
              row.parent,
              run,
            ),
        ),
      );
    }
  }

  async markDeleted(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.schema();
    for (const group of chunks(ids, 60)) {
      const placeholders = group.map(() => '?').join(',');
      await this.db
        .prepare(`UPDATE photos SET deleted = 1 WHERE id IN (${placeholders})`)
        .bind(...group)
        .run();
    }
  }

  async deleteChildren(parents: string[]): Promise<void> {
    if (parents.length === 0) return;
    await this.schema();
    for (const group of chunks(parents, 60)) {
      const placeholders = group.map(() => '?').join(',');
      await this.db
        .prepare(`UPDATE photos SET deleted = 1 WHERE parent IN (${placeholders})`)
        .bind(...group)
        .run();
    }
  }

  async pruneRun(run: string): Promise<void> {
    await this.schema();
    await this.db
      .prepare('UPDATE photos SET deleted = 1 WHERE deleted = 0 AND seen_run <> ?')
      .bind(run)
      .run();
  }

  async folders(): Promise<Set<string>> {
    await this.schema();
    const { results } = await this.db.prepare('SELECT id FROM folders').all<{ id: string }>();
    return new Set((results ?? []).map((row) => row.id));
  }

  async addFolders(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.schema();
    for (const group of chunks([...new Set(ids)], 60)) {
      await this.db.batch(
        group.map((id) =>
          this.db.prepare('INSERT INTO folders (id) VALUES (?) ON CONFLICT(id) DO NOTHING').bind(id),
        ),
      );
    }
  }

  async removeFolders(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.schema();
    for (const group of chunks([...new Set(ids)], 60)) {
      const placeholders = group.map(() => '?').join(',');
      await this.db
        .prepare(`DELETE FROM folders WHERE id IN (${placeholders})`)
        .bind(...group)
        .run();
    }
  }

  async state(): Promise<SyncState> {
    await this.schema();
    const { results } = await this.db.prepare('SELECT k, v FROM state').all<{ k: string; v: string }>();
    const out: SyncState = {};
    for (const row of results ?? []) out[row.k] = row.v;
    return out;
  }

  async setState(patch: SyncState): Promise<void> {
    const entries = Object.entries(patch);
    if (entries.length === 0) return;
    await this.schema();
    await this.db.batch(
      entries.map(([key, value]) =>
        this.db
          .prepare(
            'INSERT INTO state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
          )
          .bind(key, value),
      ),
    );
  }

  async version(): Promise<number> {
    await this.schema();
    const row = await this.db.prepare("SELECT v FROM state WHERE k = 'version'").first<{ v: string }>();
    return Number(row?.v) || 0;
  }

  async bumpVersion(): Promise<number> {
    await this.schema();
    const row = await this.db
      .prepare(
        `INSERT INTO state (k, v) VALUES ('version', '1')
         ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(state.v AS INTEGER) + 1 AS TEXT)
         RETURNING v`,
      )
      .first<{ v: string }>();
    return Number(row?.v) || 1;
  }
}

interface MemoryPhoto extends PhotoRow {
  run: string;
  deleted: boolean;
}

export class MemoryStore implements IndexStore {
  readonly kind = 'memory' as const;
  private readonly photosById = new Map<string, MemoryPhoto>();
  private readonly folderSet = new Set<string>();
  private readonly stateMap = new Map<string, string>();
  private indexVersion = 0;

  async photos(): Promise<PhotoRow[]> {
    return dedupe(
      [...this.photosById.values()]
        .filter((row) => !row.deleted)
        .sort((a, b) => a.firstSeenMs - b.firstSeenMs || a.id.localeCompare(b.id))
        .map((row) => ({ ...row })),
    );
  }

  async has(id: string): Promise<boolean> {
    const row = this.photosById.get(id);
    return Boolean(row && !row.deleted);
  }

  async count(): Promise<number> {
    return (await this.photos()).length;
  }

  async upsert(rows: PhotoRow[], run: string): Promise<void> {
    for (const row of rows) {
      const existing = this.photosById.get(row.id);
      if (!existing) {
        this.photosById.set(row.id, { ...row, run, deleted: false });
        continue;
      }
      const changed = (existing.md5 ?? '') !== (row.md5 ?? '') || existing.modifiedMs !== row.modifiedMs;
      this.photosById.set(row.id, {
        ...row,
        version: changed ? existing.version + 1 : existing.version,
        firstSeenMs: existing.firstSeenMs,
        run,
        deleted: false,
      });
    }
  }

  async markDeleted(ids: string[]): Promise<void> {
    for (const id of ids) {
      const row = this.photosById.get(id);
      if (row) row.deleted = true;
    }
  }

  async deleteChildren(parents: string[]): Promise<void> {
    const set = new Set(parents);
    for (const row of this.photosById.values()) {
      if (set.has(row.parent)) row.deleted = true;
    }
  }

  async pruneRun(run: string): Promise<void> {
    for (const row of this.photosById.values()) {
      if (!row.deleted && row.run !== run) row.deleted = true;
    }
  }

  async folders(): Promise<Set<string>> {
    return new Set(this.folderSet);
  }

  async addFolders(ids: string[]): Promise<void> {
    for (const id of ids) this.folderSet.add(id);
  }

  async removeFolders(ids: string[]): Promise<void> {
    for (const id of ids) this.folderSet.delete(id);
  }

  async state(): Promise<SyncState> {
    return Object.fromEntries(this.stateMap);
  }

  async setState(patch: SyncState): Promise<void> {
    for (const [key, value] of Object.entries(patch)) this.stateMap.set(key, value);
  }

  async version(): Promise<number> {
    return this.indexVersion;
  }

  async bumpVersion(): Promise<number> {
    this.indexVersion += 1;
    this.stateMap.set('version', String(this.indexVersion));
    return this.indexVersion;
  }
}

let localStore: MemoryStore | null = null;

/** D1 in production; an in-process index during `vite dev` and tests. */
export function openStore(env: Env): IndexStore {
  if (env.DB) return new D1Store(env.DB);
  if (!localStore) localStore = new MemoryStore();
  return localStore;
}

/** Test helper: forget the shared in-memory index. */
export function resetLocalStore(): void {
  localStore = null;
}
