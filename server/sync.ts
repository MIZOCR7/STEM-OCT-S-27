import {
  DriveError,
  FOLDER_MIME,
  IMAGE_MIME,
  VIDEO_MIME,
  forgetPhoto,
  getFileMeta,
  getStartPageToken,
  listChanges,
  listFolderPage,
  type DriveChange,
  type DriveFileMeta,
} from './drive';
import { isDriveConfigured, type Env } from './env';
import { openStore, type PhotoRow, type SyncState } from './index-store';
import { listPublicFolder, type PublicEntry } from './public-drive';

/**
 * Live synchronization with the class Drive folder.
 *
 * The Drive folder is the single source of truth. This engine keeps an index of
 * file ids and metadata and updates it from two places:
 *
 *  - a resumable recursive crawl of the folder tree (first run, and whenever the
 *    Changes token is invalidated);
 *  - the Drive Changes feed, which reports new, renamed, replaced and deleted
 *    files anywhere in the tree, including files inside subfolders.
 *
 * Work is sliced into small runs so a single HTTP request never has to walk a
 * whole library. Each run resumes from persisted state, and every run acquires a
 * short lease so two concurrent visitors do not crawl at the same time.
 */

const LOCK_MS = 90_000;
const DEFAULT_INTERVAL_SECONDS = 25;
const DEFAULT_BUDGET = 12;
const MAX_ANCESTRY_DEPTH = 24;
const MAX_ANCESTRY_LOOKUPS = 6;

export interface SyncOutcome {
  ran: boolean;
  version: number;
  crawling: boolean;
  changed: number;
  error?: string;
}

export interface SyncStatus {
  version: number;
  total: number;
  syncing: boolean;
  lastSyncMs: number;
  lastError: string | null;
}

function positive(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function intervalMs(env: Env): number {
  return positive(env.SYNC_INTERVAL_SECONDS, DEFAULT_INTERVAL_SECONDS) * 1000;
}

function modifiedMs(file: DriveFileMeta): number {
  const value = file.modifiedTime ? Date.parse(file.modifiedTime) : NaN;
  return Number.isFinite(value) ? value : 0;
}

function toRow(file: DriveFileMeta, parent: string, now: number): PhotoRow {
  return {
    id: file.id,
    name: file.name ?? '',
    mime: file.mimeType ?? '',
    md5: file.md5Checksum ?? null,
    width: Math.max(0, file.imageMediaMetadata?.width ?? 0),
    height: Math.max(0, file.imageMediaMetadata?.height ?? 0),
    modifiedMs: modifiedMs(file),
    version: 1,
    firstSeenMs: now,
    parent,
  };
}

function isImage(file: DriveFileMeta): boolean {
  return Boolean(file.mimeType && IMAGE_MIME.has(file.mimeType));
}

function isVideo(file: DriveFileMeta): boolean {
  return Boolean(file.mimeType && VIDEO_MIME.has(file.mimeType));
}

/** Both are shown as atoms; a video's atom uses a thumbnail frame. */
function isMedia(file: DriveFileMeta): boolean {
  return isImage(file) || isVideo(file);
}

function isFolder(file: DriveFileMeta): boolean {
  return file.mimeType === FOLDER_MIME;
}

function isGone(change: DriveChange): boolean {
  return Boolean(change.removed || change.file?.trashed);
}

function parseQueue(state: SyncState): string[] {
  try {
    const parsed = JSON.parse(state.queue ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function isCrawling(state: SyncState): boolean {
  return state.phase === 'listing' || state.phase === 'changes';
}

/**
 * A stable content fingerprint for the public listing (no checksums there).
 * Drive's thumbnail URLs contain a signed token that rotates on every request,
 * so the name and modification label are used instead of the image URL.
 */
function fingerprint(entry: PublicEntry): string {
  const value = `${entry.id}|${entry.name}|${entry.mime}|${entry.modified}`;
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  return `p${hash.toString(36)}`;
}

async function runPublicSync(
  env: Env,
  options: { budget?: number; force?: boolean },
): Promise<SyncOutcome> {
  const root = env.GOOGLE_DRIVE_FOLDER_ID;
  if (!root) return { ran: false, version: 0, crawling: false, changed: 0, error: 'not_configured' };

  const store = openStore(env);
  const state = await store.state();
  const now = Date.now();

  if (!options.force && Number(state.startedMs ?? 0) + LOCK_MS > now) {
    return { ran: false, version: await store.version(), crawling: isCrawling(state), changed: 0 };
  }

  await store.setState({ startedMs: String(now), lastError: '' });
  const budget = Math.max(1, options.budget ?? positive(env.SYNC_BUDGET, DEFAULT_BUDGET) * 4);
  let changed = 0;

  try {
    const folders = await store.folders();
    const known = new Map((await store.photos()).map((row) => [row.id, row]));
    const queue = parseQueue(state);
    let run = state.run || String(now);

    if (queue.length === 0 && !state.folder) {
      // A fresh pass gets its own id, so files deleted since the last pass can be
      // pruned by comparing against it.
      run = String(now);
      queue.push(root);
      await store.setState({
        run,
        phase: 'listing',
        queue: JSON.stringify(queue),
        folder: '',
        prune: '1',
      });
    }

    let spent = 0;
    while (spent < budget && queue.length > 0) {
      const folder = queue.shift() as string;
      const entries = await listPublicFolder(folder);
      spent += 1;

      const rows: PhotoRow[] = [];
      const discovered: string[] = [];
      for (const entry of entries) {
        if (entry.kind === 'folder') {
          if (!folders.has(entry.id)) {
            folders.add(entry.id);
            discovered.push(entry.id);
            queue.push(entry.id);
          }
          continue;
        }
        if (entry.kind !== 'image' && entry.kind !== 'video') continue;
        rows.push({
          id: entry.id,
          name: entry.name,
          mime: entry.mime,
          md5: fingerprint(entry),
          width: 0,
          height: 0,
          modifiedMs: 0,
          version: 1,
          firstSeenMs: now,
          parent: folder,
        });
      }

      if (discovered.length > 0) await store.addFolders(discovered);

      // Every row is written so the pass stamps `seen_run` (that is how files
      // removed from the folder are found), but only genuinely different files
      // count as a change — a quiet folder must not bump the gallery version.
      let fresh = 0;
      for (const row of rows) {
        const previous = known.get(row.id);
        if (!previous || previous.md5 !== row.md5 || previous.name !== row.name) fresh += 1;
        known.set(row.id, row);
      }
      if (rows.length > 0) {
        await store.upsert(rows, run);
        changed += fresh;
      }
      await store.setState({ queue: JSON.stringify(queue), folder: '' });
    }

    const done = queue.length === 0;
    if (done) {
      await store.pruneRun(run);
      await store.setState({
        phase: 'idle',
        queue: '[]',
        folder: '',
        prune: '0',
        lastSyncMs: String(Date.now()),
      });
    } else {
      await store.setState({ phase: 'listing', queue: JSON.stringify(queue) });
    }

    const version = changed > 0 ? await store.bumpVersion() : await store.version();
    return { ran: true, version, crawling: !done, changed };
  } catch (error) {
    const message =
      error instanceof DriveError
        ? error.message
        : error instanceof Error
          ? error.message
          : 'Drive listing failed';
    await store.setState({ lastError: message.slice(0, 300) });
    return { ran: true, version: await store.version(), crawling: true, changed, error: message };
  } finally {
    await store.setState({ startedMs: '0' }).catch(() => undefined);
  }
}

/**
 * Changes list every file the service account can see, not just this folder's
 * subtree. Walk the parents until a folder known to be inside the root turns up.
 */
async function belongsToTree(
  env: Env,
  root: string,
  folders: Set<string>,
  file: DriveFileMeta,
): Promise<boolean> {
  const stack = [...(file.parents ?? [])];
  const seen = new Set<string>();
  let lookups = MAX_ANCESTRY_LOOKUPS;

  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (!id) continue;
    if (id === root || folders.has(id)) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    if (seen.size > MAX_ANCESTRY_DEPTH || lookups <= 0) return false;
    lookups -= 1;

    let parent: DriveFileMeta | null = null;
    try {
      parent = await getFileMeta(env, id);
    } catch {
      return false;
    }
    if (!parent || parent.trashed) continue;
    for (const next of parent.parents ?? []) stack.push(next);
  }
  return false;
}

/**
 * One bounded unit of synchronization work. Safe to call from a request (via
 * waitUntil), from a cron trigger, or from the webhook receiver.
 */
export async function runSync(
  env: Env,
  options: { budget?: number; force?: boolean } = {},
): Promise<SyncOutcome> {
  const root = env.GOOGLE_DRIVE_FOLDER_ID;
  if (!root) {
    return { ran: false, version: 0, crawling: false, changed: 0, error: 'not_configured' };
  }
  if (!isDriveConfigured(env)) return runPublicSync(env, options);

  const store = openStore(env);
  const state = await store.state();
  const now = Date.now();

  if (!options.force && Number(state.startedMs ?? 0) + LOCK_MS > now) {
    return {
      ran: false,
      version: await store.version(),
      crawling: isCrawling(state),
      changed: 0,
    };
  }

  await store.setState({ startedMs: String(now), lastError: '' });
  let budget = Math.max(1, options.budget ?? positive(env.SYNC_BUDGET, DEFAULT_BUDGET));
  let changed = 0;

  try {
    if (!state.token) {
      // The token is taken *before* the crawl so nothing uploaded mid-crawl is
      // lost: the Changes feed replays those edits right after the listing.
      const token = await getStartPageToken(env);
      budget -= 1;
      state.token = token;
      state.phase = 'listing';
      state.queue = JSON.stringify([root]);
      state.folder = '';
      state.page = '';
      state.run = String(now);
      state.prune = '1';
      await store.setState({
        token,
        phase: 'listing',
        queue: state.queue,
        folder: '',
        page: '',
        run: state.run,
        prune: '1',
      });
    }

    if (!state.phase) {
      // Upgrade path: an index that exists but has never been crawled completely.
      state.phase = 'listing';
      state.queue = JSON.stringify([root]);
      state.folder = '';
      state.page = '';
      state.run = String(now);
      state.prune = '1';
      await store.setState({
        phase: 'listing',
        queue: state.queue,
        folder: '',
        page: '',
        run: state.run,
        prune: '1',
      });
    }

    // A finished index simply resumes reading the Changes feed.
    if (state.phase !== 'listing' && state.phase !== 'changes') {
      state.phase = 'changes';
      await store.setState({ phase: 'changes' });
    }

    const folders = await store.folders();
    const run = state.run || String(now);

    if (state.phase === 'listing') {
      const queue = parseQueue(state);
      if (queue.length === 0 && !state.folder) queue.push(root);

      while (budget > 0 && (queue.length > 0 || state.folder)) {
        if (!state.folder) {
          state.folder = queue[0];
          state.page = '';
        }
        const folder = state.folder;

        let page;
        try {
          page = await listFolderPage(env, folder, state.page || undefined);
        } catch (error) {
          // A folder deleted mid-crawl should not stall the whole listing.
          if (error instanceof DriveError && error.status === 404) {
            queue.shift();
            state.folder = '';
            state.page = '';
            await store.setState({ queue: JSON.stringify(queue), folder: '', page: '' });
            continue;
          }
          throw error;
        }
        budget -= 1;

        const rows: PhotoRow[] = [];
        const discovered: string[] = [];

        for (const file of page.items) {
          if (!file?.id) continue;
          if (file.trashed) continue;
          if (isFolder(file)) {
            if (file.id !== root && !folders.has(file.id)) {
              folders.add(file.id);
              discovered.push(file.id);
              queue.push(file.id);
            }
            continue;
          }
          if (!isMedia(file)) continue;
          rows.push(toRow(file, folder, now));
        }

        if (rows.length > 0) {
          await store.upsert(rows, run);
          changed += rows.length;
        }
        if (discovered.length > 0) await store.addFolders(discovered);

        if (page.nextPageToken) {
          state.page = page.nextPageToken;
        } else {
          queue.shift();
          state.folder = '';
          state.page = '';
        }
        await store.setState({
          queue: JSON.stringify(queue),
          folder: state.folder,
          page: state.page,
        });
      }

      if (queue.length === 0 && !state.folder) {
        // Everything was seen during this crawl; anything else has been deleted
        // (or moved out of the folder) while the site was offline.
        if (state.prune === '1') {
          await store.pruneRun(run);
          state.prune = '0';
        }
        state.phase = 'changes';
        await store.setState({ phase: 'changes', prune: '0' });
      }
    }

    if (state.phase === 'changes') {
      const pending: string[] = [];

      while (budget > 0 && state.token) {
        const page = await listChanges(env, state.token);
        budget -= 1;

        const removed: string[] = [];
        const left: string[] = [];
        const leftFolders: string[] = [];
        const rows: PhotoRow[] = [];
        const newFolders: string[] = [];

        for (const change of page.items) {
          const file = change.file;

          if (isGone(change)) {
            removed.push(change.fileId);
            continue;
          }
          if (!file?.id) continue;

          if (isFolder(file)) {
            if (file.id === root) continue;
            const ours = await belongsToTree(env, root, folders, file);
            if (!ours) {
              // Moved out of the folder (or never ours): its photos leave too.
              leftFolders.push(file.id);
              continue;
            }
            if (!folders.has(file.id)) {
              folders.add(file.id);
              newFolders.push(file.id);
              pending.push(file.id);
            }
            continue;
          }

          if (!isMedia(file)) continue;
          const ours = await belongsToTree(env, root, folders, file);
          if (!ours) {
            // Moved out of the folder (or trashed elsewhere in the drive).
            left.push(file.id);
            continue;
          }

          // The replacement (or rename) may have a new thumbnail URL.
          forgetPhoto(file.id);
          rows.push(toRow(file, file.parents?.[0] ?? '', now));
        }

        if (removed.length > 0) {
          await store.markDeleted(removed);
          await store.deleteChildren(removed);
          await store.removeFolders(removed);
          changed += removed.length;
        }
        if (left.length > 0) {
          await store.markDeleted(left);
          changed += left.length;
        }
        if (leftFolders.length > 0) {
          await store.deleteChildren(leftFolders);
          await store.removeFolders(leftFolders);
          changed += leftFolders.length;
        }
        if (newFolders.length > 0) await store.addFolders(newFolders);
        if (rows.length > 0) {
          await store.upsert(rows, run);
          changed += rows.length;
        }

        if (page.newStartPageToken) {
          state.token = page.newStartPageToken;
          state.phase = 'idle';
          state.lastSyncMs = String(now);
          await store.setState({
            token: state.token,
            phase: 'idle',
            lastSyncMs: state.lastSyncMs,
          });
          break;
        }
        if (!page.nextPageToken) {
          state.phase = 'idle';
          state.lastSyncMs = String(now);
          await store.setState({ phase: 'idle', lastSyncMs: state.lastSyncMs });
          break;
        }
        state.token = page.nextPageToken;
        await store.setState({ token: state.token });
      }

      // A folder that has just been moved into the tree still needs its existing
      // contents listed; finish the changes page first so its token is kept.
      if (pending.length > 0) {
        const queue = parseQueue(state).concat(pending);
        state.phase = 'listing';
        state.queue = JSON.stringify(queue);
        await store.setState({ phase: 'listing', queue: state.queue, prune: '0' });
      }
    }

    const version = changed > 0 ? await store.bumpVersion() : await store.version();
    const phase = (await store.state()).phase ?? 'idle';
    return {
      ran: true,
      version,
      crawling: phase === 'listing' || phase === 'changes',
      changed,
    };
  } catch (error) {
    const message =
      error instanceof DriveError
        ? error.message
        : error instanceof Error
          ? error.message
          : 'Drive synchronization failed';

    // An expired Changes cursor is normal after long gaps or a folder move: drop
    // it and rebuild the index from a fresh crawl.
    if (error instanceof DriveError && error.status === 410) {
      await store.setState({
        token: '',
        phase: 'listing',
        queue: JSON.stringify([root]),
        folder: '',
        page: '',
        run: String(now),
        prune: '1',
        lastError: 'Changes cursor expired; rebuilding the index',
      });
      return { ran: true, version: await store.version(), crawling: true, changed, error: message };
    }

    await store.setState({ lastError: message.slice(0, 300) });
    return { ran: true, version: await store.version(), crawling: true, changed, error: message };
  } finally {
    await store.setState({ startedMs: '0' }).catch(() => undefined);
  }
}

/**
 * Cheap freshness check run on gallery requests: starts a background sync when
 * the index is stale or a crawl is half-finished, and returns immediately.
 */
export async function ensureFresh(
  env: Env,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<void> {
  if (!env.GOOGLE_DRIVE_FOLDER_ID) return;
  const store = openStore(env);
  const state = await store.state();
  const now = Date.now();

  if (Number(state.startedMs ?? 0) + LOCK_MS > now) return;

  const crawling = isCrawling(state);
  const last = Number(state.lastSyncMs ?? 0);
  const needsToken = isDriveConfigured(env) && !state.token;
  // Without the Changes feed a pass re-reads the folder, so large collections
  // are re-read less often. Uploads still show within a minute for small ones.
  const size = isDriveConfigured(env) ? 0 : await store.count();
  const interval = intervalMs(env) * (size > 2000 ? 24 : size > 800 ? 12 : size > 300 ? 4 : 1);
  const stale = needsToken || !last || now - last > interval;
  if (!crawling && !stale) return;

  const task = runSync(env).catch((error) => {
    console.error('[sync]', error instanceof Error ? error.message : error);
  });
  if (waitUntil) waitUntil(task);
  else void task;
}

export async function syncStatus(env: Env): Promise<SyncStatus> {
  const store = openStore(env);
  const state = await store.state();
  return {
    version: await store.version(),
    total: await store.count(),
    syncing: isCrawling(state),
    lastSyncMs: Number(state.lastSyncMs ?? 0),
    lastError: state.lastError ? state.lastError : null,
  };
}

/** Full sync loop used by the verification script and manual maintenance. */
export async function drainSync(env: Env, limit = 200): Promise<SyncOutcome> {
  let outcome: SyncOutcome = { ran: false, version: 0, crawling: false, changed: 0 };
  for (let i = 0; i < limit; i += 1) {
    outcome = await runSync(env, { force: true });
    if (!outcome.ran || !outcome.crawling) break;
  }
  return outcome;
}
