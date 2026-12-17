import type { StateSnapshot, StateChangeKind } from './normalizeSnapshots';

export interface StateDiffEntry {
  key: string;
  path: string;
  changeType: StateChangeKind;
  before?: unknown;
  after?: unknown;
}

function stable(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) =>
    `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
}

function flatten(value: unknown, prefix: string, output: Map<string, unknown>, depth = 0): void {
  if (depth >= 12 || value === null || typeof value !== 'object' || Array.isArray(value)) {
    output.set(prefix, value);
    return;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) output.set(prefix, value);
  for (const [key, child] of entries) flatten(child, prefix ? `${prefix}.${key}` : key, output, depth + 1);
}

/** Deterministic key-level diff with canonical ordering and a bounded entry count. */
export function diffStateSnapshots(
  before: StateSnapshot | undefined,
  after: StateSnapshot | undefined,
  limit = 5000,
): StateDiffEntry[] {
  if (!before || !after) return [];
  const left = new Map<string, unknown>();
  const right = new Map<string, unknown>();
  for (const [key, value] of Object.entries(before.entries).sort(([a], [b]) => a.localeCompare(b))) flatten(value, key, left);
  for (const [key, value] of Object.entries(after.entries).sort(([a], [b]) => a.localeCompare(b))) flatten(value, key, right);
  const paths = [...new Set([...left.keys(), ...right.keys()])].sort();
  const result: StateDiffEntry[] = [];
  for (const path of paths) {
    const hasLeft = left.has(path);
    const hasRight = right.has(path);
    if (!hasLeft) result.push({ key: path.split('.')[0], path, changeType: 'added', after: right.get(path) });
    else if (!hasRight) result.push({ key: path.split('.')[0], path, changeType: 'removed', before: left.get(path) });
    else if (stable(left.get(path)) !== stable(right.get(path))) {
      result.push({ key: path.split('.')[0], path, changeType: 'modified', before: left.get(path), after: right.get(path) });
    }
    if (result.length >= Math.max(1, limit)) break;
  }
  return result;
}

// ─── Tenant-Isolated Diff Engine (#HRD-097) ───────────────────────────────────────

import type { TenantScope } from '../tenancy/tenant-scope';
import { joinTenantKey, tenantKeyPrefix } from '../tenancy/storage-keys';
import type { TenantAuditSink } from '../tenancy/tenant-scope';
import { recordAuditEvent } from '../audit/audit-sink';
import { KeyIndex } from './keyIndex';
import type { TenantSnapshot, TenantSnapshotEntry } from './normalizeSnapshots';

/**
 * A diff operation entry for tenant-isolated diff storage.
 */
export interface TenantDiffEntry<T = unknown> {
  /** The key that was changed */
  key: string;
  /** The operation type */
  operation: 'add' | 'remove' | 'update';
  /** The old value (for updates), or the new value (for adds) */
  oldValue?: T;
  /** The new value (for adds or updates) */
  newValue?: T;
  /** When the diff was recorded */
  timestamp: string;
  /** Optional version for conflict detection */
  version?: number;
}

/**
 * A stored diff containing multiple diff entries.
 */
export interface TenantStoredDiff<T = unknown> {
  /** Unique identifier for this diff */
  id: string;
  /** Tenant identifier */
  tenantId: string;
  /** Timestamp when the diff was created */
  createdAt: string;
  /** Entries in the diff */
  entries: TenantDiffEntry<T>[];
}

/**
 * Options for creating a diff engine.
 */
export interface TenantDiffEngineOptions<T = unknown> {
  /** Tenant scope for isolation */
  scope: TenantScope;
  /** Audit sink for logging */
  audit?: TenantAuditSink;
  /**
   * Backing map shared with other store instances (#2611). Tests share one
   * map across engines so cross-tenant leakage is observable; production
   * leaves it private per instance.
   */
  backend?: Map<string, unknown>;
}

/**
 * Tenant-isolated diff engine for tracking state changes.
 */
export class DiffEngine<T = unknown> {
  private readonly diffs: KeyIndex<TenantStoredDiff<T>>;
  private readonly entries: KeyIndex<TenantDiffEntry<T>>;
  private readonly tenantPrefix: string;
  private readonly audit: TenantAuditSink;
  private readonly scope: TenantScope;

  constructor(options: TenantDiffEngineOptions<T>) {
    this.scope = options.scope;
    this.tenantPrefix = tenantKeyPrefix(options.scope.orgId, options.scope.projectId);
    this.audit = options.audit ?? recordAuditEvent;

    const sharedBackend = (options.backend ?? null) as Map<string, unknown> | null;
    this.diffs = new KeyIndex<TenantStoredDiff<T>>(
      options.scope,
      sharedBackend
        ? { audit: this.audit, backend: sharedBackend as Map<string, TenantStoredDiff<T>> }
        : { audit: this.audit },
    );
    this.entries = new KeyIndex<TenantDiffEntry<T>>(
      options.scope,
      sharedBackend
        ? { audit: this.audit, backend: sharedBackend as Map<string, TenantDiffEntry<T>> }
        : { audit: this.audit },
    );
  }

  /**
   * Generates a tenant-prefixed key for storage operations.
   */
  getStorageKey(relativeKey: string): string {
    return joinTenantKey(this.tenantPrefix, relativeKey);
  }

  /**
   * Computes a diff between two values and stores it.
   */
  computeDiff(entry: TenantDiffEntry<T>, previous?: T): TenantDiffEntry<T> {
    const diffEntry: TenantDiffEntry<T> = {
      key: entry.key,
      operation: previous === undefined ? 'add' : 'update',
      oldValue: previous,
      newValue: entry.newValue,
      timestamp: entry.timestamp,
      version: entry.version,
    };

    if (previous === undefined) {
      diffEntry.operation = 'add';
    } else if (entry.newValue === undefined) {
      diffEntry.operation = 'remove';
    } else if (entry.newValue !== previous) {
      diffEntry.operation = 'update';
    } else {
      diffEntry.operation = 'update';
    }

    return diffEntry;
  }

  /**
   * Records a diff operation.
   */
  recordDiff(diff: TenantStoredDiff<T>): void {
    const diffKey = `diff:${diff.id}`;
    this.diffs.set(diffKey, diff);

    // Index each entry
    for (const entry of diff.entries) {
      const entryKey = `entry:${diff.id}:${entry.key}`;
      this.entries.set(entryKey, entry);
    }

    this.audit({
      action: 'diff.record',
      actor: this.scope.principal,
      target: this.getStorageKey(diffKey),
      metadata: { entryCount: diff.entries.length },
    });
  }

  /**
   * Gets a diff by ID.
   */
  getDiff(id: string): TenantStoredDiff<T> | undefined {
    const diffKey = `diff:${id}`;
    const diff = this.diffs.get(diffKey);
    if (!diff) return undefined;

    return diff;
  }

  /**
   * Gets all diffs for this tenant within a time range.
   */
  listDiffs(options?: {
    limit?: number;
    since?: string;
    before?: string;
  }): TenantStoredDiff<T>[] {
    const allDiffs: TenantStoredDiff<T>[] = [];

    for (const entry of this.diffs.entries()) {
      const diff = entry.value;
      const createdAt = new Date(diff.createdAt).getTime();

      if (options?.since) {
        const sinceTime = new Date(options.since).getTime();
        if (createdAt < sinceTime) continue;
      }

      if (options?.before) {
        const beforeTime = new Date(options.before).getTime();
        if (createdAt > beforeTime) continue;
      }

      allDiffs.push(diff);
    }

    allDiffs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    if (options?.limit) {
      return allDiffs.slice(0, options.limit);
    }

    return allDiffs;
  }

  /**
   * Gets all diff entries for a specific key.
   */
  getEntriesForKey(key: string): TenantDiffEntry<T>[] {
    const results: TenantDiffEntry<T>[] = [];

    for (const entry of this.entries.entries()) {
      if (entry.key === key) {
        results.push(entry.value);
      }
    }

    results.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    return results;
  }

  /**
   * Gets the count of diffs for this tenant.
   */
  getDiffCount(): number {
    return this.diffs.size();
  }

  /**
   * Clears all diff data for this tenant.
   */
  clear(): void {
    this.diffs.clearTenant();
    this.entries.clearTenant();
    this.audit({
      action: 'diff.clear',
      actor: this.scope.principal,
      target: this.getStorageKey('diff'),
      metadata: {},
    });
  }

  /**
   * Computes the difference between two snapshots.
   */
  diffBetween(before: TenantSnapshot<T>, after: TenantSnapshot<T>): TenantStoredDiff<T> {
    const diffEntries: TenantDiffEntry<T>[] = [];

    const beforeMap = new Map(before.entries.map((e) => [e.key, e.value]));
    const afterMap = new Map(after.entries.map((e) => [e.key, e.value]));

    // Find added and modified entries
    for (const entry of after.entries) {
      const beforeValue = beforeMap.get(entry.key);
      if (beforeValue === undefined) {
        diffEntries.push({
          key: entry.key,
          operation: 'add',
          newValue: entry.value,
          timestamp: entry.lastModified,
        });
      } else if (entry.value !== beforeValue) {
        diffEntries.push({
          key: entry.key,
          operation: 'update',
          oldValue: beforeValue,
          newValue: entry.value,
          timestamp: entry.lastModified,
        });
      }
    }

    // Find removed entries
    for (const entry of before.entries) {
      if (!afterMap.has(entry.key)) {
        diffEntries.push({
          key: entry.key,
          operation: 'remove',
          oldValue: entry.value,
          timestamp: entry.lastModified,
        });
      }
    }

    return {
      id: `diff_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      tenantId: this.scope.orgId,
      createdAt: new Date().toISOString(),
      entries: diffEntries,
    };
  }
}

/**
 * Factory function to create a DiffEngine instance.
 */
export function createDiffEngine<T = unknown>(
  options: TenantDiffEngineOptions<T>,
): DiffEngine<T> {
  return new DiffEngine(options);
}
