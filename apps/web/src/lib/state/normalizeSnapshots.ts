import type { LedgerStateChange } from '@/app/types';

export type StateChangeKind = 'added' | 'removed' | 'modified';
export type StateCategory = 'storage' | 'ledger' | 'auth' | 'balance' | 'resource' | 'other';

export interface StateSnapshot {
  id: string;
  label: string;
  ledger?: number;
  timestamp?: string;
  entries: Record<string, unknown>;
  complete: boolean;
  source: string;
}

export interface StateMutation {
  id: string;
  key: string;
  contractId: string;
  namespace: string;
  category: StateCategory;
  changeType: StateChangeKind;
  before?: unknown;
  after?: unknown;
  ledger?: number;
  timestamp?: string;
  actor?: string;
  callId?: string;
  traceNodeId?: string;
  logId?: string;
  source: string;
}

export interface StateInspectorData {
  runId: string;
  snapshots: StateSnapshot[];
  mutations: StateMutation[];
  quality: { status: 'complete' | 'partial' | 'unavailable'; message: string; artifactCount: number };
}

export const MAX_HOST_SNAPSHOT_IMPORT_BYTES = 5 * 1024 * 1024;
const MAX_IMPORTED_SNAPSHOTS = 10_000;

const SENSITIVE_KEY = /(secret|private.?key|token|password|credential|seed|payload|signature|authorization)/i;
const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const first = (...values: unknown[]): unknown => values.find((value) => value !== undefined && value !== null);

function safeValue(value: unknown, key = ''): unknown {
  if (SENSITIVE_KEY.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.slice(0, 500).map((item) => safeValue(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([childKey, child]) => [childKey, safeValue(child, childKey)]));
  }
  if (typeof value === 'string' && value.length > 4096) return value.slice(0, 4096) + '…';
  return value;
}

function categoryFor(key: string, namespace: string): StateCategory {
  const value = `${key} ${namespace}`.toLowerCase();
  if (/auth|signer|allowance|permit/.test(value)) return 'auth';
  if (/balance|trustline|token/.test(value)) return 'balance';
  if (/ttl|rent|resource|footprint/.test(value)) return 'resource';
  if (/ledger|account|sequence/.test(value)) return 'ledger';
  if (/contract|storage|data/.test(value)) return 'storage';
  return 'other';
}

function normalizeMutation(raw: unknown, index: number, source: string): StateMutation | null {
  const item = asRecord(raw);
  const key = String(first(item.key, item.id, item.ledgerKey, item.storageKey) ?? '');
  if (!key) return null;
  const before = first(item.before, item.oldValue, item.previous);
  const after = first(item.after, item.newValue, item.value);
  const explicit = String(first(item.changeType, item.type, item.operation) ?? '').toLowerCase();
  const changeType: StateChangeKind = explicit.includes('delete') || after === undefined
    ? 'removed' : explicit.includes('create') || before === undefined ? 'added' : 'modified';
  const namespace = String(first(item.namespace, item.entryType, item.type) ?? key.split(':')[0] ?? 'unknown');
  return {
    id: String(first(item.id, item.eventId) ?? `${source}:mutation:${index}:${key}`),
    key,
    contractId: String(first(item.contractId, item.contract, item.address) ?? 'ledger'),
    namespace,
    category: categoryFor(key, namespace),
    changeType,
    ...(before !== undefined ? { before: safeValue(before, key) } : {}),
    ...(after !== undefined ? { after: safeValue(after, key) } : {}),
    ...(typeof first(item.ledger, item.ledgerSequence, item.ledger_seq) === 'number'
      ? { ledger: Number(first(item.ledger, item.ledgerSequence, item.ledger_seq)) } : {}),
    ...(typeof item.timestamp === 'string' ? { timestamp: item.timestamp } : {}),
    ...(typeof first(item.actor, item.source) === 'string' ? { actor: String(first(item.actor, item.source)) } : {}),
    ...(typeof first(item.callId, item.invocationId) === 'string' ? { callId: String(first(item.callId, item.invocationId)) } : {}),
    ...(typeof first(item.traceNodeId, item.traceId) === 'string' ? { traceNodeId: String(first(item.traceNodeId, item.traceId)) } : {}),
    ...(typeof item.logId === 'string' ? { logId: item.logId } : {}),
    source,
  };
}

function normalizeSnapshot(raw: unknown, index: number, source: string): StateSnapshot | null {
  const item = asRecord(raw);
  const entries = asRecord(first(item.entries, item.state, item.storage, item.values));
  if (!Object.keys(entries).length && !Array.isArray(item.entries)) return null;
  const ledger = first(item.ledger, item.ledgerSequence, item.ledger_seq);
  const timestamp = first(item.timestamp, item.createdAt, item.time);
  return {
    id: String(first(item.id, item.snapshotId) ?? `${source}:snapshot:${index}`),
    label: String(first(item.label, item.name) ?? (typeof ledger === 'number' ? `Ledger ${ledger}` : `Snapshot ${index + 1}`)),
    ...(typeof ledger === 'number' ? { ledger } : {}),
    ...(typeof timestamp === 'string' ? { timestamp } : {}),
    entries: Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => [key, safeValue(value, key)])),
    complete: item.complete !== false && item.partial !== true,
    source,
  };
}

function artifactRecords(document: unknown): { snapshots: unknown[]; mutations: unknown[] } {
  const root = asRecord(document);
  const data = asRecord(root.data);
  const snapshots = first(root.snapshots, root.stateSnapshots, data.snapshots, data.stateSnapshots);
  const mutations = first(root.mutations, root.stateChanges, root.events, data.mutations, data.stateChanges);
  return {
    snapshots: Array.isArray(snapshots) ? snapshots : [],
    mutations: Array.isArray(mutations) ? mutations : [],
  };
}

export function normalizeSnapshots(input: {
  runId: string;
  artifacts?: unknown[];
  ledgerChanges?: LedgerStateChange[];
}): StateInspectorData {
  const snapshots: StateSnapshot[] = [];
  const mutations: StateMutation[] = [];
  (input.artifacts ?? []).forEach((document, artifactIndex) => {
    const source = `artifact-${artifactIndex + 1}`;
    const records = artifactRecords(document);
    records.snapshots.forEach((raw, index) => {
      const snapshot = normalizeSnapshot(raw, index, source);
      if (snapshot) snapshots.push(snapshot);
    });
    records.mutations.forEach((raw, index) => {
      const mutation = normalizeMutation(raw, index, source);
      if (mutation) mutations.push(mutation);
    });
  });

  if (!mutations.length) {
    (input.ledgerChanges ?? []).forEach((change, index) => {
      const mutation = normalizeMutation({
        ...change,
        key: change.id,
        namespace: change.entryType,
        contractId: change.id.split(':')[0] ?? 'ledger',
        changeType: change.changeType,
        before: change.before ? parseValue(change.before) : undefined,
        after: change.after ? parseValue(change.after) : undefined,
      }, index, 'ledger-footprint');
      if (mutation) mutations.push(mutation);
    });
  }

  mutations.sort((a, b) => (a.ledger ?? Number.MAX_SAFE_INTEGER) - (b.ledger ?? Number.MAX_SAFE_INTEGER)
    || a.key.localeCompare(b.key) || a.id.localeCompare(b.id));

  if (!snapshots.length && mutations.length) {
    const state: Record<string, unknown> = {};
    snapshots.push({ id: 'initial', label: 'Initial state', entries: {}, complete: false, source: 'derived' });
    mutations.forEach((mutation, index) => {
      if (mutation.changeType === 'removed') delete state[mutation.key];
      else state[mutation.key] = mutation.after;
      snapshots.push({
        id: `mutation-${index + 1}`,
        label: mutation.ledger ? `Ledger ${mutation.ledger}` : `After ${index + 1} mutations`,
        ...(mutation.ledger !== undefined ? { ledger: mutation.ledger } : {}),
        ...(mutation.timestamp ? { timestamp: mutation.timestamp } : {}),
        entries: { ...state },
        complete: false,
        source: 'derived from mutation events',
      });
    });
  }

  snapshots.sort((a, b) => (a.ledger ?? Number.MAX_SAFE_INTEGER) - (b.ledger ?? Number.MAX_SAFE_INTEGER)
    || (a.timestamp ?? '').localeCompare(b.timestamp ?? '') || a.id.localeCompare(b.id));

  const artifactCount = input.artifacts?.length ?? 0;
  const status = snapshots.length && snapshots.every((snapshot) => snapshot.complete) && artifactCount
    ? 'complete' : snapshots.length || mutations.length ? 'partial' : 'unavailable';
  return {
    runId: input.runId,
    snapshots,
    mutations,
    quality: {
      status,
      artifactCount,
      message: status === 'complete'
        ? 'State snapshots were loaded from run artifacts.'
        : status === 'partial'
          ? 'Some state was reconstructed from mutation events or ledger footprints; missing history is not assumed unchanged.'
          : 'No state snapshots or mutation artifacts are available for this run.',
    },
  };
}

export function importHostExecutionSnapshot(document: unknown, expectedRunId: string): StateInspectorData {
  const root = asRecord(document);
  const context = asRecord(root.executionContext);
  const snapshots = context.snapshots;
  const mutations = context.mutations;
  if (root.schemaVersion !== 1) throw new Error('Unsupported host snapshot schema version.');
  if (root.runId !== expectedRunId) throw new Error('This snapshot belongs to a different run.');
  if (!Array.isArray(snapshots) || snapshots.length === 0 || snapshots.length > MAX_IMPORTED_SNAPSHOTS) {
    throw new Error(`The execution context must contain between 1 and ${MAX_IMPORTED_SNAPSHOTS} snapshots.`);
  }
  if (mutations !== undefined && !Array.isArray(mutations)) {
    throw new Error('Execution-context mutations must be an array.');
  }
  for (const [index, raw] of snapshots.entries()) {
    const snapshot = asRecord(raw);
    const entries = snapshot.entries;
    if (typeof snapshot.id !== 'string' || !snapshot.id.trim()
      || !entries || typeof entries !== 'object' || Array.isArray(entries)) {
      throw new Error(`Snapshot ${index + 1} must have an id and an entries object.`);
    }
    if (snapshot.ledger !== undefined
      && (typeof snapshot.ledger !== 'number' || !Number.isSafeInteger(snapshot.ledger) || snapshot.ledger < 0)) {
      throw new Error(`Snapshot ${index + 1} has an invalid ledger sequence.`);
    }
    if (snapshot.timestamp !== undefined
      && (typeof snapshot.timestamp !== 'string' || Number.isNaN(Date.parse(snapshot.timestamp)))) {
      throw new Error(`Snapshot ${index + 1} has an invalid timestamp.`);
    }
  }
  if (mutations?.some((mutation) => {
    const item = asRecord(mutation);
    return typeof item.key !== 'string' || !item.key.trim();
  })) {
    throw new Error('Every execution-context mutation must have a key.');
  }

  return normalizeSnapshots({
    runId: expectedRunId,
    artifacts: [{ snapshots, mutations: mutations ?? [] }],
  });
}

function parseValue(raw: string): unknown {
  try { return JSON.parse(raw) as unknown; } catch { return raw; }
}

// ─── Tenant-Isolated State Management (#HRD-097) ─────────────────────────────────

import type { TenantScope } from '../tenancy/tenant-scope';
import { joinTenantKey, tenantKeyPrefix } from '../tenancy/storage-keys';
import type { TenantAuditSink } from '../tenancy/tenant-scope';
import { recordAuditEvent } from '../audit/audit-sink';
import { KeyIndex } from './keyIndex';

/**
 * A normalized snapshot entry for tenant-isolated storage.
 */
export interface TenantSnapshotEntry<T = unknown> {
  /** The key within the tenant namespace */
  key: string;
  /** The value at this key */
  value: T;
  /** When this entry was last modified */
  lastModified: string;
  /** Optional version for conflict detection */
  version?: number;
}

/**
 * A normalized snapshot containing multiple entries for tenant storage.
 */
export interface TenantSnapshot<T = unknown> {
  /** Tenant identifier */
  tenantId: string;
  /** Timestamp when the snapshot was created */
  createdAt: string;
  /** Entries in the snapshot */
  entries: TenantSnapshotEntry<T>[];
}

/**
 * Options for creating a snapshot normalizer.
 */
export interface NormalizeSnapshotsOptions<T = unknown> {
  /** Tenant scope for isolation */
  scope: TenantScope;
  /** Audit sink for logging */
  audit?: TenantAuditSink;
  /**
   * Backing map shared with other store instances (#2611). Production passes
   * nothing and gets a private map; tests deliberately share one map so the
   * isolation suite proves prefixing holds even over a global store.
   */
  backend?: Map<string, unknown>;
}

/**
 * Result of merging snapshots.
 */
export interface MergeResult<T = unknown> {
  /** Entries that were newly added */
  added: TenantSnapshotEntry<T>[];
  /** Entries that were updated */
  updated: TenantSnapshotEntry<T>[];
  /** Entries that were skipped (already newer or same) */
  skipped: number;
  /** Errors that occurred during merge */
  errors: Array<{ key: string; error: string }>;
}

/**
 * Difference between two snapshots.
 */
export interface SnapshotDiff<T = unknown> {
  /** Entries added in the after snapshot */
  added: TenantSnapshotEntry<T>[];
  /** Entries removed in the after snapshot */
  removed: TenantSnapshotEntry<T>[];
  /** Entries modified in the after snapshot */
  modified: TenantSnapshotEntry<T>[];
  /** Entries unchanged between snapshots */
  unchanged: TenantSnapshotEntry<T>[];
}

/**
 * Tenant-isolated snapshot normalizer.
 * Provides methods to normalize, merge, and compare snapshots.
 */
export class NormalizeSnapshots<T = unknown> {
  private readonly index: KeyIndex<TenantSnapshotEntry<T>>;
  private readonly tenantPrefix: string;
  private readonly audit: TenantAuditSink;
  private readonly scope: TenantScope;

  constructor(options: NormalizeSnapshotsOptions<T>) {
    this.scope = options.scope;
    this.tenantPrefix = tenantKeyPrefix(options.scope.orgId, options.scope.projectId);
    this.audit = options.audit ?? recordAuditEvent;
    this.index = new KeyIndex<TenantSnapshotEntry<T>>(
      options.scope,
      options.backend
        ? { audit: this.audit, backend: options.backend as Map<string, TenantSnapshotEntry<T>> }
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
   * Applies a snapshot's entries to the current state.
   * Returns how many entries were added/updated.
   */
  normalize(snapshot: TenantSnapshot<T>): void {
    // Store each entry indexed by its key
    for (const entry of snapshot.entries) {
      this.index.set(entry.key, entry);
    }

    this.audit({
      action: 'snapshot.normalize',
      actor: this.scope.principal,
      target: this.getStorageKey(`snapshot:${snapshot.createdAt}`),
      metadata: { entryCount: snapshot.entries.length },
    });
  }

  /**
   * Merges a snapshot into existing state.
   * Returns the merge result indicating what changed.
   */
  merge(snapshot: TenantSnapshot<T>): MergeResult<T> {
    const result: MergeResult<T> = {
      added: [],
      updated: [],
      skipped: 0,
      errors: [],
    };

    for (const entry of snapshot.entries) {
      try {
        const existing = this.index.get(entry.key);

        if (!existing) {
          result.added.push(entry);
          this.index.set(entry.key, entry);
        } else {
          // Check if the entry should be updated (newer or different)
          const existingTime = new Date(existing.lastModified).getTime();
          const entryTime = new Date(entry.lastModified).getTime();

          if (entryTime > existingTime) {
            result.updated.push(entry);
            this.index.set(entry.key, entry);
          } else {
            result.skipped++;
          }
        }
      } catch (error) {
        result.errors.push({
          key: entry.key,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.audit({
      action: 'snapshot.merge',
      actor: this.scope.principal,
      target: this.getStorageKey('snapshot'),
      metadata: {
        addedCount: result.added.length,
        updatedCount: result.updated.length,
        skippedCount: result.skipped,
        errorCount: result.errors.length,
      },
    });

    return result;
  }

  /**
   * Gets the current state for a specific key.
   */
  getState(key: string): T | undefined {
    const entry = this.index.get(key);
    return entry?.value;
  }

  /**
   * Gets the snapshot for a specific key.
   */
  getSnapshot(key: string): TenantSnapshotEntry<T> | undefined {
    return this.index.get(key);
  }

  /**
   * Gets all current entries as a snapshot-like object.
   */
  getCurrentSnapshot(): TenantSnapshot<T> | null {
    const entries: TenantSnapshotEntry<T>[] = [];

    for (const entry of this.index.entries()) {
      entries.push(entry[1]); // entry is [key, value], so entry[1] is the TenantSnapshotEntry
    }

    if (entries.length === 0) {
      return null;
    }

    return {
      tenantId: this.scope.orgId,
      createdAt: new Date().toISOString(),
      entries,
    };
  }

  /**
   * Compares two snapshots and returns the differences.
   */
  compare(before: TenantSnapshot<T>, after: TenantSnapshot<T>): SnapshotDiff<T> {
    const diff: SnapshotDiff<T> = {
      added: [],
      removed: [],
      modified: [],
      unchanged: [],
    };

    const beforeMap = new Map(before.entries.map((e) => [e.key, e]));
    const afterMap = new Map(after.entries.map((e) => [e.key, e]));

    // Find added and modified entries
    for (const entry of after.entries) {
      const beforeEntry = beforeMap.get(entry.key);
      if (!beforeEntry) {
        diff.added.push(entry);
      } else if (
        entry.value !== beforeEntry.value ||
        entry.lastModified !== beforeEntry.lastModified
      ) {
        diff.modified.push(entry);
      } else {
        diff.unchanged.push(entry);
      }
    }

    // Find removed entries
    for (const entry of before.entries) {
      if (!afterMap.has(entry.key)) {
        diff.removed.push(entry);
      }
    }

    return diff;
  }

  /**
   * Clears all snapshot data for this tenant.
   */
  clear(): void {
    this.index.clearTenant();
    this.audit({
      action: 'snapshot.clear',
      actor: this.scope.principal,
      target: this.getStorageKey('snapshot'),
      metadata: {},
    });
  }

  /**
   * Gets the count of entries for this tenant.
   */
  getEntryCount(): number {
    return this.index.size();
  }
}

/**
 * Factory function to create a NormalizeSnapshots instance.
 */
export function createNormalizeSnapshots<T = unknown>(
  options: NormalizeSnapshotsOptions<T>,
): NormalizeSnapshots<T> {
  return new NormalizeSnapshots(options);
}
