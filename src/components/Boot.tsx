import { SITE } from '../config';

export function Boot({ loaded, total, label = 'Gathering memories' }: { loaded: number; total: number; label?: string }) {
  const progress = total > 0 ? Math.min(1, loaded / total) : 0;
  return (
    <main className="boot">
      <div className="boot__inner">
        <div className="boot__mark">
          <span className="mark__dot" />
          {SITE.mark}
        </div>
        <p className="boot__label">{label}</p>
        <div className="boot__bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
          <span style={{ transform: `scaleX(${progress})` }} />
        </div>
        <p className="boot__count">
          {total > 0 ? `${loaded.toLocaleString()} / ${total.toLocaleString()}` : 'opening the folder'}
        </p>
      </div>
    </main>
  );
}
