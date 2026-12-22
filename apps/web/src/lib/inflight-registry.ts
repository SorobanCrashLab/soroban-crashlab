/**
 * Keyed in-flight registry (#2574).
 *
 * Concurrent callers with the same key share one promise, so storage is hit
 * once. The entry is removed the moment the work settles (no stale results are
 * ever served afterwards) and also after `timeoutMs` so a hung operation can't
 * pin a key forever; callers arriving after a timeout start fresh work.
 */

interface Entry {
  promise: Promise<unknown>;
  timer: ReturnType<typeof setTimeout>;
}

export const DEFAULT_INFLIGHT_TIMEOUT_MS = 30_000;

export class InflightRegistry {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly timeoutMs: number = DEFAULT_INFLIGHT_TIMEOUT_MS) {}

  get size(): number {
    return this.entries.size;
  }

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const existing = this.entries.get(key);
    if (existing) return existing.promise as Promise<T>;

    let promise: Promise<T>;
    try { promise = work(); } catch (e) { promise = Promise.reject(e); }
    const entry: Entry = {
      promise,
      timer: setTimeout(() => this.release(key, entry), this.timeoutMs),
    };
    (entry.timer as { unref?: () => void }).unref?.();
    this.entries.set(key, entry);

    const done = () => this.release(key, entry);
    promise.then(done, done);
    return promise;
  }

  private release(key: string, entry: Entry): void {
    clearTimeout(entry.timer);
    // Only delete our own entry; a newer one may have replaced it after timeout.
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }
}
