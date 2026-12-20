// Unified data cache with snapshot/restore and atomic batch commit primitives (#2276, #2533).
import type { QueryKey } from "./queryKeys";

export interface CacheEntry<T> {
  data: T;
  fetchedAt: number;
}

export type CacheBatchOperation =
  | { key: QueryKey; kind: "set"; data: unknown }
  | { key: QueryKey; kind: "delete" };

export class SimpleQueryCache {
  private store = new Map<string, CacheEntry<unknown>>();

  private keyToString(key: QueryKey): string {
    return JSON.stringify(key);
  }

  get<T>(key: QueryKey): CacheEntry<T> | undefined {
    return this.store.get(this.keyToString(key)) as CacheEntry<T> | undefined;
  }

  set<T>(key: QueryKey, data: T): void {
    this.store.set(this.keyToString(key), { data, fetchedAt: Date.now() });
  }

  invalidate(key: QueryKey): void {
    this.store.delete(this.keyToString(key));
  }

  invalidatePrefix(prefix: QueryKey): void {
    const prefixStr = this.keyToString(prefix).slice(0, -1);
    for (const storedKey of this.store.keys()) {
      if (storedKey.startsWith(prefixStr)) this.store.delete(storedKey);
    }
  }

  /** Capture a deep-cloned snapshot of the cache for atomic rollback. */
  snapshot(): Map<string, CacheEntry<unknown>> {
    const copy = new Map<string, CacheEntry<unknown>>();
    for (const [k, entry] of this.store.entries()) {
      copy.set(k, {
        data:
          entry.data !== null && typeof entry.data === "object"
            ? structuredClone(entry.data)
            : entry.data,
        fetchedAt: entry.fetchedAt,
      });
    }
    return copy;
  }

  /** Restore a previously captured snapshot. */
  restore(snapshot: Map<string, CacheEntry<unknown>>): void {
    this.store = new Map(snapshot);
  }

  /**
   * Atomically apply a batch of cache writes/deletes. Restores the prior
   * snapshot if any operation throws.
   */
  applyBatch(operations: readonly CacheBatchOperation[]): void {
    const previous = this.snapshot();
    try {
      const now = Date.now();
      for (const op of operations) {
        const keyStr = this.keyToString(op.key);
        if (op.kind === "delete") {
          this.store.delete(keyStr);
        } else {
          this.store.set(keyStr, { data: op.data, fetchedAt: now });
        }
      }
    } catch (error) {
      this.restore(previous);
      throw error;
    }
  }

  clear(): void {
    this.store.clear();
  }
}

export const queryCache = new SimpleQueryCache();
