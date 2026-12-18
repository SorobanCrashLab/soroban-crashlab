/**
 * Bounded TTL query-result cache (#2254).
 *
 * Only query operations are cached; mutations and subscriptions always run.
 * Keys include the normalized query text, variables and operation name, so
 * two callers with different variables never share a result. Entries expire
 * after `ttlMs` and the map is capped to `maxEntries` (oldest insertion is
 * evicted first) to keep memory bounded under traffic.
 */

export interface QueryCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export interface QueryCache {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
  clear(): void;
  readonly size: number;
}

export const DEFAULT_CACHE_TTL_MS = 5_000;
export const DEFAULT_MAX_CACHE_ENTRIES = 200;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([key, val]) => `${JSON.stringify(key)}:${stableStringify(val)}`).join(',')}}`;
}

export function buildCacheKey(
  query: string,
  variables?: Record<string, unknown> | null,
  operationName?: string | null,
  scope?: string | null,
): string {
  // Collapse insignificant whitespace so formatting differences hit the cache.
  const normalized = query.replace(/\s+/g, ' ').trim();
  return `${operationName ?? ''}\u0000${scope ?? 'anonymous'}\u0000${normalized}\u0000${stableStringify(variables ?? {})}`;
}

export function createQueryCache(options: QueryCacheOptions = {}): QueryCache {
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, { value: unknown; expiresAt: number }>();

  const pruneExpired = () => {
    const current = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= current) entries.delete(key);
    }
  };

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value) {
      if (ttlMs <= 0 || maxEntries <= 0) return;
      pruneExpired();
      if (!entries.has(key) && entries.size >= maxEntries) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      entries.set(key, { value, expiresAt: now() + ttlMs });
    },
    delete(key) {
      entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    get size() {
      pruneExpired();
      return entries.size;
    },
  };
}
