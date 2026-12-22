/**
 * Two-tier derived-artifact cache (in-memory LRU + IndexedDB persistence)
 * with content-hash invalidation for the Client-Side WASM Analysis Engine (#2318).
 */

import { computeContentHash } from './wasm/codecs';
import { emitAnalysisTelemetry } from './wasm/loader';
import { type AnalysisOperation } from './wasm/types';

export const ANALYSIS_CACHE_SCHEMA_VERSION = 'v1';
const IDB_DB_NAME = 'crashlab_wasm_analysis_cache';
const IDB_STORE_NAME = 'derived_artifacts';

export interface AnalysisCacheEntry<TValue = unknown> {
  key: string;
  operation: AnalysisOperation;
  contentHash: string;
  schemaVersion: string;
  value: TValue;
  byteSize?: number;
  createdAt: number;
  expiresAt: number;
}

export interface AnalysisCacheOptions {
  /** Max items retained in the synchronous in-memory LRU tier. Defaults to 128. */
  maxEntries?: number;
  /** Max size in bytes for a single cached artifact. Defaults to 4 MiB. */
  maxEntryBytes?: number;
  /** Max aggregate size in bytes retained in memory. Defaults to 32 MiB. */
  maxTotalBytes?: number;
  /** Time-to-live in milliseconds. Defaults to 30 minutes. */
  ttlMs?: number;
  /** Schema version token; bumping invalidates stale entries automatically. */
  schemaVersion?: string;
  /** Enable IndexedDB backing store when available in the browser. Defaults to true. */
  enableIndexedDb?: boolean;
}

export interface AnalysisCacheStats {
  memoryEntries: number;
  memoryBytes: number;
  hits: number;
  misses: number;
  invalidations: number;
  rejectedOversized: number;
}

/** Builds a deterministic cache key from operation name, schema version, and content hash. */
export function buildAnalysisCacheKey(
  operation: AnalysisOperation,
  contentHash: string,
  schemaVersion: string = ANALYSIS_CACHE_SCHEMA_VERSION,
): string {
  return `${schemaVersion}:${operation}:${contentHash}`;
}

const DEFAULT_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

function estimateValueBytes(value: unknown): number {
  if (value === null || value === undefined) return 8;
  if (typeof value === 'string') return value.length * 2;
  if (value instanceof Uint8Array) return value.byteLength;
  try {
    return JSON.stringify(value).length * 2;
  } catch {
    return DEFAULT_MAX_ENTRY_BYTES + 1;
  }
}

export class AnalysisArtifactCache {
  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;
  private readonly maxTotalBytes: number;
  private readonly ttlMs: number;
  private readonly schemaVersion: string;
  private readonly enableIndexedDb: boolean;
  private readonly memoryStore = new Map<string, AnalysisCacheEntry>();

  private memoryBytes = 0;
  private hits = 0;
  private misses = 0;
  private invalidations = 0;
  private rejectedOversized = 0;

  constructor(options: AnalysisCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 128);
    this.maxEntryBytes = Math.max(64, options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES);
    this.maxTotalBytes = Math.max(this.maxEntryBytes, options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
    this.ttlMs = Math.max(1000, options.ttlMs ?? 30 * 60 * 1000);
    this.schemaVersion = options.schemaVersion ?? ANALYSIS_CACHE_SCHEMA_VERSION;
    this.enableIndexedDb = options.enableIndexedDb ?? true;
  }

  /** Computes the canonical content hash for an arbitrary payload. */
  public hashPayload(payload: unknown): string {
    return computeContentHash(payload);
  }

  /** Looks up a cached derived artifact by operation and contentHash. */
  public async get<TValue>(
    operation: AnalysisOperation,
    contentHash: string,
  ): Promise<TValue | null> {
    const key = buildAnalysisCacheKey(operation, contentHash, this.schemaVersion);
    const now = Date.now();

    const memEntry = this.memoryStore.get(key);
    if (memEntry) {
      if (
        memEntry.expiresAt > now &&
        memEntry.contentHash === contentHash &&
        memEntry.schemaVersion === this.schemaVersion
      ) {
        // Refresh LRU order
        this.memoryStore.delete(key);
        this.memoryStore.set(key, memEntry);
        this.hits += 1;
        emitAnalysisTelemetry({
          type: 'cache_hit',
          operation,
          contentHash,
        });
        return memEntry.value as TValue;
      }
      this.deleteMemoryKey(key);
      this.invalidations += 1;
    }

    if (this.enableIndexedDb && typeof indexedDB !== 'undefined') {
      const idbEntry = await this.readFromIndexedDb<TValue>(key);
      if (
        idbEntry &&
        idbEntry.expiresAt > now &&
        idbEntry.contentHash === contentHash &&
        idbEntry.schemaVersion === this.schemaVersion
      ) {
        this.promoteToMemory(idbEntry);
        this.hits += 1;
        emitAnalysisTelemetry({
          type: 'cache_hit',
          operation,
          contentHash,
        });
        return idbEntry.value;
      }
    }

    this.misses += 1;
    emitAnalysisTelemetry({
      type: 'cache_miss',
      operation,
      contentHash,
    });
    return null;
  }

  /** Stores a derived artifact keyed by operation and contentHash. */
  public async set<TValue>(
    operation: AnalysisOperation,
    contentHash: string,
    value: TValue,
  ): Promise<void> {
    const byteSize = estimateValueBytes(value);
    if (byteSize > this.maxEntryBytes) {
      this.rejectedOversized += 1;
      emitAnalysisTelemetry({
        type: 'oom_guard_tripped',
        operation,
        contentHash,
        reason: `Cache entry (${byteSize} bytes) exceeds maxEntryBytes (${this.maxEntryBytes})`,
      });
      return;
    }

    const key = buildAnalysisCacheKey(operation, contentHash, this.schemaVersion);
    const now = Date.now();
    const entry: AnalysisCacheEntry<TValue> = {
      key,
      operation,
      contentHash,
      schemaVersion: this.schemaVersion,
      value,
      byteSize,
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };

    this.promoteToMemory(entry);

    if (this.enableIndexedDb && typeof indexedDB !== 'undefined') {
      await this.writeToIndexedDb(entry);
    }
  }

  /** Invalidates all cached artifacts matching a specific contentHash across operations. */
  public async invalidateByHash(contentHash: string): Promise<number> {
    let removed = 0;
    for (const [key, entry] of this.memoryStore.entries()) {
      if (entry.contentHash === contentHash) {
        this.deleteMemoryKey(key);
        removed += 1;
      }
    }
    this.invalidations += removed;
    return removed;
  }

  /** Invalidates all cached artifacts for a specific operation. */
  public async invalidateOperation(operation: AnalysisOperation): Promise<number> {
    let removed = 0;
    for (const [key, entry] of this.memoryStore.entries()) {
      if (entry.operation === operation) {
        this.deleteMemoryKey(key);
        removed += 1;
      }
    }
    this.invalidations += removed;
    return removed;
  }

  /** Clears the entire memory and IndexedDB artifact cache. */
  public async clear(): Promise<void> {
    this.invalidations += this.memoryStore.size;
    this.memoryStore.clear();
    this.memoryBytes = 0;
  }

  /** Returns cache hit/miss and entry count statistics. */
  public getStats(): AnalysisCacheStats {
    return {
      memoryEntries: this.memoryStore.size,
      memoryBytes: this.memoryBytes,
      hits: this.hits,
      misses: this.misses,
      invalidations: this.invalidations,
      rejectedOversized: this.rejectedOversized,
    };
  }

  private deleteMemoryKey(key: string): void {
    const existing = this.memoryStore.get(key);
    if (!existing) return;
    this.memoryStore.delete(key);
    this.memoryBytes = Math.max(0, this.memoryBytes - (existing.byteSize ?? 0));
  }

  private promoteToMemory<TValue>(entry: AnalysisCacheEntry<TValue>): void {
    const entryBytes = entry.byteSize ?? estimateValueBytes(entry.value);
    const normalized: AnalysisCacheEntry<TValue> = { ...entry, byteSize: entryBytes };
    if (this.memoryStore.has(normalized.key)) {
      this.deleteMemoryKey(normalized.key);
    }
    while (
      this.memoryStore.size > 0 &&
      (this.memoryStore.size >= this.maxEntries ||
        this.memoryBytes + entryBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.memoryStore.keys().next().value;
      if (oldestKey === undefined) break;
      this.deleteMemoryKey(oldestKey);
    }
    this.memoryStore.set(normalized.key, normalized);
    this.memoryBytes += entryBytes;
  }

  private async openDatabase(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return null;
    return new Promise((resolve) => {
      try {
        const request = indexedDB.open(IDB_DB_NAME, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
            db.createObjectStore(IDB_STORE_NAME, { keyPath: 'key' });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  private async readFromIndexedDb<TValue>(
    key: string,
  ): Promise<AnalysisCacheEntry<TValue> | null> {
    const db = await this.openDatabase();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE_NAME, 'readonly');
        const store = tx.objectStore(IDB_STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => {
          db.close();
          resolve((req.result as AnalysisCacheEntry<TValue> | undefined) ?? null);
        };
        req.onerror = () => {
          db.close();
          resolve(null);
        };
      } catch {
        db.close();
        resolve(null);
      }
    });
  }

  private async writeToIndexedDb<TValue>(
    entry: AnalysisCacheEntry<TValue>,
  ): Promise<void> {
    const db = await this.openDatabase();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
        const store = tx.objectStore(IDB_STORE_NAME);
        store.put(entry);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
      } catch {
        db.close();
        resolve();
      }
    });
  }
}

let sharedCache: AnalysisArtifactCache | null = null;

export function getSharedAnalysisCache(
  options?: AnalysisCacheOptions,
): AnalysisArtifactCache {
  if (!sharedCache) {
    sharedCache = new AnalysisArtifactCache(options);
  }
  return sharedCache;
}

export function resetSharedAnalysisCache(): void {
  sharedCache = null;
}
