import { useEffect, useRef, useState } from 'react';
import { Boot } from './components/Boot';
import { Gallery } from './components/Gallery';
import { SITE } from './config';
import { ApiError, getSession, getSyncStatus, loadPhotos } from './lib/api';
import type { Photo, PhotoSource, SessionState } from './lib/types';

/** Keeps atoms where they are while the Drive folder changes underneath. */
function mergePhotos(previous: Photo[], next: Photo[]): Photo[] {
  const byId = new Map(next.map((photo) => [photo.id, photo]));
  const kept: Photo[] = [];
  for (const photo of previous) {
    const updated = byId.get(photo.id);
    if (updated) kept.push(updated);
  }
  const known = new Set(previous.map((photo) => photo.id));
  for (const photo of next) {
    if (!known.has(photo.id)) kept.push(photo);
  }
  return kept;
}

export default function App() {
  const [session, setSession] = useState<SessionState | null>(null);
  const [photos, setPhotos] = useState<Photo[] | null>(null);
  const [source, setSource] = useState<PhotoSource>('public');
  const [progress, setProgress] = useState({ loaded: 0, total: 0 });
  const [error, setError] = useState<string | null>(null);
  const [offline, setOffline] = useState<{ kind: 'network' | 'server'; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [arrival, setArrival] = useState<{ count: number; at: number } | null>(null);

  const versionRef = useRef(0);
  const photosRef = useRef<Photo[] | null>(null);
  photosRef.current = photos;

  useEffect(() => {
    let cancelled = false;

    const run = async () => {
      setPhotos(null);
      setError(null);
      setOffline(null);
      setSyncing(false);

      let state: SessionState;
      try {
        state = await getSession();
      } catch (caught) {
        if (cancelled) return;
        setOffline({
          kind: caught instanceof ApiError ? 'server' : 'network',
          message:
            caught instanceof ApiError && caught.message !== caught.code
              ? caught.message
              : 'The archive is not answering on this address.',
        });
        return;
      }
      if (cancelled) return;
      setSession(state);
      if (!state.configured) return;

      try {
        const result = await loadPhotos((loaded, total) => {
          if (!cancelled) setProgress({ loaded, total });
        });
        if (cancelled) return;
        versionRef.current = result.version;
        setPhotos(result.photos);
        setSource(result.source);
      } catch (caught) {
        if (cancelled) return;
        if (caught instanceof ApiError && caught.status === 401) {
          setAttempt((value) => value + 1);
          return;
        }
        setError(
          caught instanceof ApiError && caught.message
            ? caught.message
            : 'The photographs are unavailable right now.',
        );
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  // Retries by itself while the archive is unreachable: a phone or tablet loses
  // its connection for a moment far more often than it loses it for good.
  useEffect(() => {
    if (!offline) return;
    const delay = Math.min(30_000, 2_000 * 2 ** Math.min(attempt, 4));
    const timer = window.setTimeout(() => setAttempt((value) => value + 1), delay);
    const retry = () => setAttempt((value) => value + 1);
    window.addEventListener('online', retry);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('online', retry);
    };
  }, [offline, attempt]);

  const configured = Boolean(session?.configured);
  const ready = photos !== null;

  // Live updates: the server keeps the Drive index fresh; this poll notices when
  // it changes and folds new, replaced and deleted photographs into the field.
  useEffect(() => {
    if (!configured || !ready) return;

    let cancelled = false;
    let busy = false;
    let timer = 0;

    const schedule = (delay: number) => {
      if (cancelled) return;
      timer = window.setTimeout(poll, delay);
    };

    const poll = async () => {
      if (cancelled || busy) return;
      busy = true;
      let delay = 15_000;
      try {
        const status = await getSyncStatus();
        if (cancelled) return;
        setSyncing(status.syncing);
        delay = status.syncing ? 3_000 : 15_000;

        if (status.version !== versionRef.current) {
          const result = await loadPhotos();
          if (cancelled) return;
          const previous = photosRef.current ?? [];
          const known = new Set(previous.map((photo) => photo.id));
          const added = result.photos.filter((photo) => !known.has(photo.id)).length;
          const merged = mergePhotos(previous, result.photos);
          versionRef.current = result.version;
          setPhotos(merged);
          setSource(result.source);
          if (added > 0) setArrival({ count: added, at: Date.now() });
          delay = result.photos.length === 0 ? 3_000 : delay;
        } else if ((photosRef.current?.length ?? 0) === 0) {
          delay = 3_000;
        }
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 401) {
          setAttempt((value) => value + 1);
          return;
        }
        delay = 20_000;
      } finally {
        busy = false;
        schedule(delay);
      }
    };

    const onVisible = () => {
      if (document.hidden) return;
      window.clearTimeout(timer);
      schedule(120);
    };

    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    schedule(300);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [configured, ready]);

  useEffect(() => {
    if (!arrival) return;
    const timer = window.setTimeout(() => setArrival(null), 12_000);
    return () => window.clearTimeout(timer);
  }, [arrival]);

  if (offline) {
    return (
      <main className="state">
        <div className="state__inner">
          <span className="mark__dot" />
          <h1>{offline.kind === 'network' ? 'Offline' : 'Not available'}</h1>
          <p>
            {offline.kind === 'network'
              ? 'We could not reach the archive. Check your connection — this page retries on its own.'
              : offline.message}
          </p>
          <button type="button" onClick={() => setAttempt((value) => value + 1)}>
            Try again
          </button>
        </div>
      </main>
    );
  }

  if (!session) {
    return <Boot loaded={0} total={0} label="Opening" />;
  }

  if (!session.configured) {
    return (
      <main className="state">
        <div className="state__inner">
          <span className="mark__dot" />
          <h1>{SITE.title}</h1>
          <p>The archive is being prepared. Please come back in a moment.</p>
        </div>
      </main>
    );
  }

  if (error) {
    return (
      <main className="state">
        <div className="state__inner">
          <span className="mark__dot" />
          <h1>Not now</h1>
          <p>{error}</p>
          <button type="button" onClick={() => setAttempt((value) => value + 1)}>
            Try again
          </button>
        </div>
      </main>
    );
  }

  if (!photos || (photos.length === 0 && syncing)) {
    return (
      <Boot
        loaded={progress.loaded}
        total={progress.total}
        label={progress.total > 0 ? 'Gathering photographs' : 'Synchronizing the folder'}
      />
    );
  }

  if (photos.length === 0) {
    return (
      <main className="state">
        <div className="state__inner">
          <span className="mark__dot" />
          <h1>{SITE.title}</h1>
          <p>There are no photographs in the folder yet.</p>
        </div>
      </main>
    );
  }

  return (
    <Gallery
      photos={photos}
      source={source}
      syncing={syncing}
      arrival={arrival ? arrival.count : 0}
    />
  );
}
