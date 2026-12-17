export const STORE_CONFLICT_CODE = 'STORE_CONFLICT';

export class StoreConflictError extends Error {
  readonly code = STORE_CONFLICT_CODE;
  readonly retryable = true;

  constructor(
    readonly resourceId: string,
    readonly expectedVersion: number,
    readonly actualVersion: number,
  ) {
    super(
      actualVersion < 0
        ? `${resourceId} no longer exists (expected version ${expectedVersion})`
        : `${resourceId} changed from version ${expectedVersion} to ${actualVersion}`,
    );
    this.name = 'StoreConflictError';
  }
}

export interface VersionedRecord {
  readonly id: string;
  readonly version: number;
}

export interface VersionedCollection<T extends VersionedRecord> {
  readonly revision: number;
  readonly items: readonly T[];
}

export type StoreMutationResult<T> =
  | { readonly ok: true; readonly value: T; readonly revision: number }
  | {
      readonly ok: false;
      readonly error: StoreConflictError;
      readonly revision: number;
    };

export interface StoreConflictView {
  readonly code: typeof STORE_CONFLICT_CODE;
  readonly resourceId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;
  readonly message: string;
  readonly retryable: true;
}

export function toStoreConflictView(error: StoreConflictError): StoreConflictView {
  return {
    code: error.code,
    resourceId: error.resourceId,
    expectedVersion: error.expectedVersion,
    actualVersion: error.actualVersion,
    message: error.message,
    retryable: error.retryable,
  };
}

export interface RecordCasResult<T extends VersionedRecord> {
  readonly state: VersionedCollection<T>;
  readonly value?: T;
  readonly error?: StoreConflictError;
}

export function compareAndSwapRecord<T extends VersionedRecord>(
  state: VersionedCollection<T>,
  id: string,
  expectedVersion: number,
  update: (current: T) => T,
): RecordCasResult<T> {
  const index = state.items.findIndex((item) => item.id === id);
  const current = index >= 0 ? state.items[index] : undefined;
  if (!current || current.version !== expectedVersion) {
    return {
      state,
      error: new StoreConflictError(id, expectedVersion, current?.version ?? -1),
    };
  }

  const value = update(current);
  if (value.version !== current.version + 1) {
    throw new Error(`CAS update for ${id} must increment its version`);
  }

  const items = [...state.items];
  items[index] = value;
  return { state: { revision: state.revision + 1, items }, value };
}

export interface CollectionCasResult<T extends VersionedRecord> {
  readonly state: VersionedCollection<T>;
  readonly value?: readonly T[];
  readonly error?: StoreConflictError;
}

function payloadWithoutVersion<T extends VersionedRecord>(record: T): string {
  const { version: _version, ...payload } = record;
  return JSON.stringify(payload);
}

export function compareAndSwapCollection<T extends VersionedRecord>(
  state: VersionedCollection<T>,
  expectedRevision: number,
  update: (items: readonly T[]) => readonly T[],
): CollectionCasResult<T> {
  if (state.revision !== expectedRevision) {
    return {
      state,
      error: new StoreConflictError('collection', expectedRevision, state.revision),
    };
  }

  const value = update(state.items);
  const previous = new Map(state.items.map((item) => [item.id, item]));
  for (const item of value) {
    const before = previous.get(item.id);
    if (!before) continue;
    const changed = payloadWithoutVersion(before) !== payloadWithoutVersion(item);
    if (changed && item.version <= before.version) {
      throw new Error(`CAS update for ${item.id} must increment its version`);
    }
  }

  return { state: { revision: state.revision + 1, items: value }, value };
}
