interface Entry<T> {
  value: T;
  bytes: number;
  last: number;
}

interface Queued {
  url: string;
  priority: number;
}

interface CacheOptions {
  maxBytes: number;
  maxEntries: number;
  maxActive: number;
}

/**
 * Priority loader with an LRU budget. Textures and decoded images both use it,
 * so off-screen tiles release memory instead of accumulating forever.
 */
export class AssetCache<T> {
  private entries = new Map<string, Entry<T>>();
  private queue = new Map<string, Queued>();
  private pending = new Set<string>();
  private failed = new Map<string, number>();
  private active = 0;
  private bytes = 0;
  private lastPump = 0;
  frame = 0;

  constructor(
    private readonly load: (url: string) => Promise<{ value: T; bytes: number }>,
    private readonly disposeValue: (value: T) => void,
    private readonly options: CacheOptions,
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    entry.last = this.frame;
    return entry.value;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  request(key: string, url: string, priority: number): void {
    if (this.entries.has(key) || this.pending.has(key)) return;
    const failedAt = this.failed.get(key);
    if (failedAt) {
      if (performance.now() - failedAt < 60_000) return;
      this.failed.delete(key);
    }
    const existing = this.queue.get(key);
    if (existing) {
      existing.priority = Math.max(existing.priority, priority);
      return;
    }
    if (this.queue.size > 1600) return;
    this.queue.set(key, { url, priority });
  }

  /** Starts the most urgent loads, at most `maxActive` at a time. */
  pump(now: number): void {
    if (this.active >= this.options.maxActive || this.queue.size === 0) return;
    if (now - this.lastPump < 80) return;
    this.lastPump = now;

    const slots = this.options.maxActive - this.active;
    const items = [...this.queue.entries()]
      .sort((a, b) => b[1].priority - a[1].priority)
      .slice(0, slots);

    for (const [key, item] of items) {
      this.queue.delete(key);
      this.pending.add(key);
      this.active += 1;
      this.load(item.url)
        .then(({ value, bytes }) => {
          this.entries.set(key, { value, bytes, last: this.frame });
          this.bytes += bytes;
        })
        .catch(() => {
          this.failed.set(key, performance.now());
        })
        .finally(() => {
          this.active -= 1;
          this.pending.delete(key);
        });
    }
  }

  evict(visible: Set<string>): void {
    if (this.bytes <= this.options.maxBytes && this.entries.size <= this.options.maxEntries) return;

    const candidates = [...this.entries.entries()]
      .filter(([key]) => !visible.has(key))
      .sort((a, b) => a[1].last - b[1].last);

    for (const [key, entry] of candidates) {
      if (this.bytes <= this.options.maxBytes * 0.82 && this.entries.size <= this.options.maxEntries * 0.9) {
        break;
      }
      this.entries.delete(key);
      this.bytes -= entry.bytes;
      this.disposeValue(entry.value);
    }
  }

  clear(): void {
    for (const entry of this.entries.values()) this.disposeValue(entry.value);
    this.entries.clear();
    this.queue.clear();
    this.pending.clear();
    this.failed.clear();
    this.bytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }
}
