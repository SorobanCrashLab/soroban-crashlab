/**
 * Offline mutation queue for the CrashLab PWA (#2260, #2543).
 *
 * Mutating requests are persisted with an idempotency key and replayed once
 * connectivity returns. Replay is FIFO and deduplicates by key so a retry
 * after an ambiguous network failure cannot create two campaigns/runs.
 *
 * Acks survive reload via persisted acked idempotency keys; conflicts are
 * surfaced for operator/user resolution.
 */

export interface QueuedMutation {
  id: string;
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  idempotencyKey: string;
  body?: string;
  createdAt: number;
  attempts: number;
  lastError?: string;
}

export interface QueuedConflict {
  id: string;
  idempotencyKey: string;
  url: string;
  status: number;
  message: string;
  at: number;
}

export interface QueueState {
  entries: QueuedMutation[];
  ackedKeys: string[];
  conflicts: QueuedConflict[];
}

export interface EnqueueInput {
  id: string;
  method: QueuedMutation['method'];
  url: string;
  idempotencyKey: string;
  body?: string;
  now?: number;
}

const MAX_QUEUE_SIZE = 100;
const MAX_ACKED_KEYS = 500;
const MAX_ATTEMPTS = 5;

export function emptyQueueState(): QueueState {
  return { entries: [], ackedKeys: [], conflicts: [] };
}

function normalizeState(state: readonly QueuedMutation[] | QueueState): QueueState {
  if (Array.isArray(state)) return { entries: [...state], ackedKeys: [], conflicts: [] };
  return {
    entries: [...(state.entries ?? [])],
    ackedKeys: [...(state.ackedKeys ?? [])],
    conflicts: [...(state.conflicts ?? [])],
  };
}

export function enqueue(queue: readonly QueuedMutation[] | QueueState, input: EnqueueInput): QueuedMutation[] & { state?: QueueState } {
  const state = normalizeState(queue);
  if (state.ackedKeys.includes(input.idempotencyKey)) return state.entries;
  if (state.entries.some((entry) => entry.idempotencyKey === input.idempotencyKey)) return state.entries;
  const entry: QueuedMutation = {
    id: input.id,
    method: input.method,
    url: input.url,
    idempotencyKey: input.idempotencyKey,
    body: input.body,
    createdAt: input.now ?? Date.now(),
    attempts: 0,
  };
  return [...state.entries, entry].slice(-MAX_QUEUE_SIZE);
}

export function enqueueState(state: QueueState, input: EnqueueInput): QueueState {
  const normalized = normalizeState(state);
  if (normalized.ackedKeys.includes(input.idempotencyKey)) return normalized;
  if (normalized.entries.some((entry) => entry.idempotencyKey === input.idempotencyKey)) return normalized;
  const entry: QueuedMutation = {
    id: input.id,
    method: input.method,
    url: input.url,
    idempotencyKey: input.idempotencyKey,
    body: input.body,
    createdAt: input.now ?? Date.now(),
    attempts: 0,
  };
  return { ...normalized, entries: [...normalized.entries, entry].slice(-MAX_QUEUE_SIZE) };
}

export function acknowledge(queue: readonly QueuedMutation[], id: string): QueuedMutation[] {
  return queue.filter((entry) => entry.id !== id);
}

export function acknowledgeState(state: QueueState, id: string, now = Date.now()): QueueState {
  const normalized = normalizeState(state);
  const entry = normalized.entries.find((e) => e.id === id);
  const ackedKeys = entry
    ? [...normalized.ackedKeys.filter((k) => k !== entry.idempotencyKey), entry.idempotencyKey].slice(-MAX_ACKED_KEYS)
    : normalized.ackedKeys;
  return { ...normalized, entries: normalized.entries.filter((e) => e.id !== id), ackedKeys };
}

export function recordAttempt(queue: readonly QueuedMutation[], id: string): QueuedMutation[] {
  return queue.map((entry) => entry.id === id ? { ...entry, attempts: entry.attempts + 1 } : entry);
}

export function recordAttemptState(state: QueueState, id: string, error?: string): QueueState {
  const normalized = normalizeState(state);
  return {
    ...normalized,
    entries: normalized.entries.map((entry) => entry.id === id ? { ...entry, attempts: entry.attempts + 1, lastError: error ?? entry.lastError } : entry),
  };
}

export function recordConflictState(state: QueueState, id: string, status: number, message: string, now = Date.now()): QueueState {
  const normalized = normalizeState(state);
  const entry = normalized.entries.find((e) => e.id === id);
  if (!entry) return normalized;
  const conflict: QueuedConflict = { id: entry.id, idempotencyKey: entry.idempotencyKey, url: entry.url, status, message, at: now };
  const conflicts = [...normalized.conflicts.filter((c) => c.idempotencyKey !== entry.idempotencyKey), conflict].slice(-100);
  // Conflict means server responded; do not replay again automatically.
  return acknowledgeState({ ...normalized, conflicts }, id, now);
}

export function replayableMutations(queue: readonly QueuedMutation[] | QueueState): QueuedMutation[] {
  const entries = Array.isArray(queue) ? queue : queue.entries;
  return entries.filter((entry) => entry.attempts < MAX_ATTEMPTS);
}

/**
 * Marks one replay attempt. Successful entries are removed immediately;
 * ambiguous failures remain queued with a persisted attempt count, so a
 * reload/reconnect cannot replay a mutation without the same idempotency key.
 */
export function replayMutationQueue(
  queue: readonly QueuedMutation[],
  replay: (mutation: QueuedMutation) => 'applied' | 'retry',
): QueuedMutation[] {
  let next = [...queue];
  for (const mutation of replayableMutations(next)) {
    const outcome = replay(mutation);
    if (outcome === 'applied') {
      next = acknowledge(next, mutation.id);
    } else {
      next = recordAttempt(next, mutation.id);
    }
  }
  return next;
}

export function serializeQueue(queue: readonly QueuedMutation[]): string {
  return JSON.stringify(queue);
}

export function serializeQueueState(state: QueueState): string {
  return JSON.stringify(normalizeState(state));
}

export function parseQueue(json: string | null): QueuedMutation[] {
  const state = parseQueueState(json);
  return state.entries;
}

export function parseQueueState(json: string | null): QueueState {
  if (!json) return emptyQueueState();
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) {
      // Legacy shape: array of entries
      return { entries: parsed.filter(isQueuedMutation).slice(-MAX_QUEUE_SIZE), ackedKeys: [], conflicts: [] };
    }
    if (!parsed || typeof parsed !== 'object') return emptyQueueState();
    const obj = parsed as Partial<QueueState>;
    const entries = Array.isArray(obj.entries) ? obj.entries.filter(isQueuedMutation).slice(-MAX_QUEUE_SIZE) : [];
    const ackedKeys = Array.isArray(obj.ackedKeys) ? obj.ackedKeys.filter((k): k is string => typeof k === 'string').slice(-MAX_ACKED_KEYS) : [];
    const conflicts = Array.isArray(obj.conflicts) ? obj.conflicts.filter(isQueuedConflict).slice(-100) : [];
    return { entries, ackedKeys, conflicts };
  } catch {
    return emptyQueueState();
  }
}

function isQueuedMutation(entry: unknown): entry is QueuedMutation {
  if (!entry || typeof entry !== 'object') return false;
  const candidate = entry as Partial<QueuedMutation>;
  return typeof candidate.id === 'string'
    && typeof candidate.url === 'string'
    && typeof candidate.idempotencyKey === 'string'
    && typeof candidate.attempts === 'number';
}

function isQueuedConflict(entry: unknown): entry is QueuedConflict {
  if (!entry || typeof entry !== 'object') return false;
  const c = entry as Partial<QueuedConflict>;
  return typeof c.id === 'string' && typeof c.idempotencyKey === 'string' && typeof c.url === 'string' && typeof c.status === 'number' && typeof c.message === 'string' && typeof c.at === 'number';
}

export type ReplayResult = { id: string; ok: boolean; status?: number; conflict?: boolean };

/**
 * Replay pending mutations exactly once per entry. Successful (2xx) and
 * duplicate (409/422 with idempotent conflict) responses ack the entry.
 * Conflicts are surfaced and acked so they do not replay again.
 */
export async function reconcileQueueState(
  state: QueueState,
  sender: (entry: QueuedMutation) => Promise<Response>,
): Promise<{ state: QueueState; results: ReplayResult[] }> {
  let next = normalizeState(state);
  const results: ReplayResult[] = [];
  for (const entry of replayableMutations(next)) {
    try {
      const res = await sender(entry);
      if (res.ok) {
        next = acknowledgeState(next, entry.id);
        results.push({ id: entry.id, ok: true, status: res.status });
        continue;
      }
      if (res.status === 409 || res.status === 422) {
        const message = await safeMessage(res);
        next = recordConflictState(next, entry.id, res.status, message);
        results.push({ id: entry.id, ok: false, status: res.status, conflict: true });
        continue;
      }
      next = recordAttemptState(next, entry.id, `http_${res.status}`);
      results.push({ id: entry.id, ok: false, status: res.status });
    } catch (err) {
      next = recordAttemptState(next, entry.id, err instanceof Error ? err.message : String(err));
      results.push({ id: entry.id, ok: false });
    }
  }
  return { state: next, results };
}

async function safeMessage(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.slice(0, 500) || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}
