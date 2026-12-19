/**
 * Tenant-isolated key index (#HRD-097).
 *
 * Provides a namespace-prefixed key index that isolates data between tenants.
 * All keys are prefixed with the tenant's scope prefix to prevent cross-tenant access.
 *
 * Usage:
 * ```typescript
 * const index = createKeyIndex(scope);
 * index.set('run:abc123', { data: '...' });
 * const value = index.get('run:abc123');
 * ```
 */

import type { TenantScope } from '../tenancy/tenant-scope';
import { joinTenantKey, tenantKeyPrefix } from '../tenancy/storage-keys';
import type { TenantAuditSink } from '../tenancy/tenant-scope';
import { recordAuditEvent } from '../audit/audit-sink';

/**
 * A tenant-isolated key-value index.
 * All operations are scoped to the tenant context.
 */
export class KeyIndex<T = unknown> {
  private readonly map: Map<string, T> = new Map();
  private readonly tenantPrefix: string;
  private readonly audit: TenantAuditSink;

  constructor(
    scope: TenantScope,
    options?: {
      backend?: Map<string, T>;
      audit?: TenantAuditSink;
    },
  ) {
    this.tenantPrefix = tenantKeyPrefix(scope.orgId, scope.projectId);
    this.map = options?.backend ?? new Map();
    this.audit = options?.audit ?? recordAuditEvent;
  }

  /**
   * Generates a tenant-prefixed key for storage operations.
   * Throws if the key would escape the tenant prefix.
   */
  private tenantKey(relativeKey: string): string {
    return joinTenantKey(this.tenantPrefix, relativeKey);
  }

  /**
   * Returns the tenant-prefixed storage key for a given relative key.
   */
  getStorageKey(relativeKey: string): string {
    return this.tenantKey(relativeKey);
  }

  /**
   * Checks if a key belongs to this tenant's namespace.
   */
  isTenantKey(key: string): boolean {
    return key.startsWith(this.tenantPrefix);
  }

  /**
   * Gets a value by key. Returns undefined if not found.
   * Never reveals whether a key exists but belongs to another tenant.
   */
  get(key: string): T | undefined {
    const tenantKey = this.tenantKey(key);
    return this.map.get(tenantKey);
  }

  /**
   * Sets a value by key.
   */
  set(key: string, value: T): void {
    const tenantKey = this.tenantKey(key);
    this.map.set(tenantKey, value);
  }

  /**
   * Checks if a key exists in this tenant's namespace.
   */
  has(key: string): boolean {
    const tenantKey = this.tenantKey(key);
    return this.map.has(tenantKey);
  }

  /**
   * Deletes a key from this tenant's namespace.
   * Returns true if the key existed and was deleted.
   */
  delete(key: string): boolean {
    const tenantKey = this.tenantKey(key);
    return this.map.delete(tenantKey);
  }

  /**
   * Gets all keys in this tenant's namespace.
   */
  keys(): Iterable<string> {
    const tenantPrefixLen = this.tenantPrefix.length;
    const tenantPrefix = this.tenantPrefix;
    const map = this.map;
    return {
      *[Symbol.iterator]() {
        for (const key of map.keys()) {
          if (key.startsWith(tenantPrefix)) {
            yield key.slice(tenantPrefixLen);
          }
        }
      },
    };
  }

  /**
   * Gets all entries in this tenant's namespace.
   */
  entries(): Iterable<[string, T]> {
    const tenantPrefixLen = this.tenantPrefix.length;
    const tenantPrefix = this.tenantPrefix;
    const map = this.map;
    return {
      *[Symbol.iterator]() {
        for (const [key, value] of map.entries()) {
          if (key.startsWith(tenantPrefix)) {
            yield [key.slice(tenantPrefixLen), value];
          }
        }
      },
    };
  }

  /**
   * Gets all values in this tenant's namespace.
   */
  values(): Iterable<T> {
    const tenantPrefixLen = this.tenantPrefix.length;
    const tenantPrefix = this.tenantPrefix;
    const map = this.map;
    return {
      *[Symbol.iterator]() {
        for (const [key, value] of map.entries()) {
          if (key.startsWith(tenantPrefix)) {
            yield value;
          }
        }
      },
    };
  }

  /**
   * Clears all entries for this tenant.
   */
  clearTenant(): void {
    const tenantPrefixLen = this.tenantPrefix.length;
    for (const key of Array.from(this.map.keys())) {
      if (key.startsWith(this.tenantPrefix)) {
        this.map.delete(key);
      }
    }
  }

  /**
   * Gets the count of entries for this tenant.
   */
  size(): number {
    let count = 0;
    for (const key of this.map.keys()) {
      if (key.startsWith(this.tenantPrefix)) {
        count++;
      }
    }
    return count;
  }
}

/**
 * Creates a tenant-isolated key index.
 * Factory function for creating KeyIndex instances.
 */
export function createKeyIndex<T = unknown>(
  scope: TenantScope,
  options?: {
    backend?: Map<string, T>;
    audit?: TenantAuditSink;
  },
): KeyIndex<T> {
  return new KeyIndex(scope, options);
}

// ─── Backward Compatibility (deprecated) ───────────────────────────────────────
// These exports maintain compatibility with existing code that expects the old API.

import type { StateMutation, StateCategory, StateChangeKind } from './normalizeSnapshots';

/**
 * Represents an indexed state key (legacy interface).
 * @deprecated Use KeyIndex class instead.
 */
export interface IndexedStateKey {
  key: string;
  contractId: string;
  namespace: string;
  category: StateCategory;
  mutations: StateMutation[];
  latestLedger?: number;
}

/**
 * Build a stable, searchable index once instead of rescanning every event per keystroke.
 * @deprecated Use KeyIndex class for tenant isolation.
 */
export function buildStateKeyIndex(mutations: readonly StateMutation[]): IndexedStateKey[] {
  const index = new Map<string, IndexedStateKey>();
  for (const mutation of mutations) {
    const existing = index.get(mutation.key);
    if (existing) {
      existing.mutations.push(mutation);
      if (mutation.ledger !== undefined) existing.latestLedger = Math.max(existing.latestLedger ?? mutation.ledger, mutation.ledger);
    } else {
      index.set(mutation.key, {
        key: mutation.key,
        contractId: mutation.contractId,
        namespace: mutation.namespace,
        category: mutation.category,
        mutations: [mutation],
        ...(mutation.ledger !== undefined ? { latestLedger: mutation.ledger } : {}),
      });
    }
  }
  return [...index.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Search the index by contract or namespace.
 * @deprecated Use KeyIndex class for tenant isolation.
 */
export function searchStateKeyIndex(index: readonly IndexedStateKey[], query: string): IndexedStateKey[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...index];
  return index.filter((entry) =>
    [entry.key, entry.contractId, entry.namespace, entry.category].some((value) => value.toLowerCase().includes(needle)),
  );
}
