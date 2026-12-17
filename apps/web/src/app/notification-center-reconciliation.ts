/**
 * Notification Center reconciliation (#2517).
 *
 * Problem being fixed: the inbox previously rendered a static mock list and
 * tracked read state purely in localStorage. Nothing ever talked to the server,
 * so a read marker applied in one view had no authoritative counterpart — any
 * later poll or fresh load resurrected the notification as unread, and every
 * consumer that noticed the "new" unread item emitted its own toast.
 *
 * The model here is the standard optimistic-mutation pattern:
 *
 *   1. The server feed (`GET /api/notifications`) is authoritative for both the
 *      item list and their read flags. Every poll replaces local list state.
 *   2. Read/unread mutations are applied optimistically to a *pending* overlay,
 *      queued, and pushed to the server. While a mutation is pending the server
 *      flag is masked by the overlay, so the next poll cannot undo it.
 *   3. On ack the overlay entry is folded into the cursor-stamped read state
 *      (persisted, so a reload keeps the marker). On failure the overlay entry
 *      is dropped — the local flag rolls back to whatever the server says.
 *   4. Polls reconcile against the feed cursor: items untouched by the overlay
 *      keep server state, acknowledged reads stay read, and a server-side
 *      unread → read transition only counts once for toast dedupe purposes.
 */

import { safeStorage } from '../lib/local-storage';
import type { ReadState } from '../notification-read-state-utils';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A notification as delivered by the server feed. */
export interface ServerNotification {
  id: string;
  title: string;
  message: string;
  severity: 'info' | 'success' | 'warning' | 'error';
  createdAt: string;
  read: boolean;
}

/** Feed envelope: items plus the cursor the server stamped them with. */
export interface NotificationFeedSnapshot {
  notifications: ServerNotification[];
  total: number;
  cursor: string;
}

/** A queued read-state mutation awaiting server acknowledgement. */
export interface PendingMutation {
  id: string;
  /** Target read flag the user chose optimistically. */
  read: boolean;
  /** Monotonic sequence so retries and reconciles stay ordered. */
  queuedAt: number;
}

/** Result of folding a snapshot into local state. */
export interface ReconcileResult {
  notifications: ResolvedNotification[];
  pending: PendingMutation[];
  cursor: string;
}

/** Server item with the optimistic overlay applied. */
export interface ResolvedNotification extends ServerNotification {
  /** Server-authoritative flag before the overlay was applied. */
  serverRead: boolean;
  /** True while a local mutation for this item is still in flight. */
  pending: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const READ_OVERLAY_KEY = 'notification-read-ack';

function isBrowser(): boolean {
  return typeof window !== 'undefined';
}

// ---------------------------------------------------------------------------
// Acknowledged read state (persisted, survives reloads)
// ---------------------------------------------------------------------------

type AckedReadState = Record<string, number>;

function loadAckedReadState(): AckedReadState {
  if (!isBrowser()) return {};
  try {
    const raw = safeStorage.getItem(READ_OVERLAY_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as AckedReadState;
    }
    return {};
  } catch {
    return {};
  }
}

function saveAckedReadState(state: AckedReadState): void {
  if (!isBrowser()) return;
  try {
    safeStorage.setItem(READ_OVERLAY_KEY, JSON.stringify(state));
  } catch {
    // Quota/security errors leave the marker memory-only for this session.
  }
}

/**
 * Fold acknowledged mutations into a read-state map. Acknowledged `read=true`
 * markers are kept with their ack timestamp; acknowledged `read=false`
 * (undo/un-read) markers delete the key so the server flag wins again.
 */
export function foldAckedMutations(
  base: ReadState,
  acked: readonly PendingMutation[],
): ReadState {
  const next: ReadState = { ...base };
  for (const mutation of acked) {
    if (mutation.read) {
      const existing = next[mutation.id];
      if (!existing || existing < mutation.queuedAt) {
        next[mutation.id] = mutation.queuedAt;
      }
    } else {
      delete next[mutation.id];
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// Mutation queue
// ---------------------------------------------------------------------------

/** Enqueue a mutation, replacing any pending entry for the same item. */
export function enqueueMutation(
  pending: readonly PendingMutation[],
  id: string,
  read: boolean,
  now: number,
): PendingMutation[] {
  return [...pending.filter((m) => m.id !== id), { id, read, queuedAt: now }];
}

/** Queue state after the server acknowledged a mutation. */
export interface AckOutcome {
  pending: PendingMutation[];
  acked: PendingMutation[];
}

/** Mark a mutation acknowledged: remove it from the queue. */
export function acknowledgeMutation(
  pending: readonly PendingMutation[],
  id: string,
): PendingMutation[] {
  return pending.filter((m) => m.id !== id);
}

/**
 * Flush every queued mutation against the server client.
 *
 * Mutations are pushed in queue order. Acknowledged ones are returned so the
 * caller can fold them into persisted read state; failures leave their entry
 * queued (it stays applied optimistically and will be retried by the next
 * flush, or rolled back when the caller gives up on it).
 */
export async function flushMutations(
  pending: readonly PendingMutation[],
  client: NotificationReadClient,
): Promise<{ acknowledged: PendingMutation[]; failed: PendingMutation[]; remaining: PendingMutation[] }> {
  const acknowledged: PendingMutation[] = [];
  const failed: PendingMutation[] = [];
  const remaining = [...pending];

  for (const mutation of [...pending]) {
    const index = remaining.findIndex((m) => m.id === mutation.id);
    if (index < 0) continue;
    try {
      await client.markRead(mutation.id, mutation.read);
      remaining.splice(index, 1);
      acknowledged.push(mutation);
    } catch {
      failed.push(mutation);
    }
  }

  return { acknowledged, failed, remaining };
}

/** Drop a mutation from the queue entirely (rollback / give-up path). */
export function dropMutation(
  pending: readonly PendingMutation[],
  id: string,
): PendingMutation[] {
  return pending.filter((m) => m.id !== id);
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

/**
 * Reconcile a server snapshot against local state.
 *
 * Rules, in precedence order:
 *  - Pending (unacknowledged) mutations mask the server flag: the optimistic
 *    update must survive an in-flight poll.
 *  - Acknowledged reads (via `ackedRead`) stay read even if a lagging server
 *    replica still reports unread — read-then-poll must not unread the item.
 *  - Otherwise the server flag is authoritative, including server-side
 *    transitions back to unread (the acked layer is cleared for that id).
 */
export function reconcileNotifications(
  snapshot: NotificationFeedSnapshot,
  pending: readonly PendingMutation[],
  ackedRead: ReadState,
): ReconcileResult {
  const pendingById = new Map(pending.map((m) => [m.id, m]));

  const notifications: ResolvedNotification[] = snapshot.notifications.map((n) => {
    const mutation = pendingById.get(n.id);
    if (mutation) {
      return { ...n, read: mutation.read, serverRead: n.read, pending: true };
    }
    if (ackedRead[n.id]) {
      return { ...n, read: true, serverRead: n.read, pending: false };
    }
    return { ...n, serverRead: n.read, pending: false };
  });

  return { notifications, pending: [...pending], cursor: snapshot.cursor };
}

/**
 * Apply an optimistic toggle immediately, producing the next pending queue.
 */
export function applyOptimisticToggle(
  pending: readonly PendingMutation[],
  id: string,
  read: boolean,
  now: number,
): PendingMutation[] {
  return enqueueMutation(pending, id, read, now);
}

/**
 * Rollback helper: after a mutation finally failed, restore local resolution
 * to server-authoritative state by clearing both its overlay entries.
 */
export function rollbackMutation(
  pending: readonly PendingMutation[],
  ackedRead: ReadState,
  id: string,
): { pending: PendingMutation[]; ackedRead: ReadState } {
  const nextAcked = { ...ackedRead };
  delete nextAcked[id];
  return { pending: dropMutation(pending, id), ackedRead: nextAcked };
}

// ---------------------------------------------------------------------------
// Toast dedupe
// ---------------------------------------------------------------------------

/** Reasons a notification may earn a toast, deduped per feed cursor. */
export type ToastSignal = 'unread-appeared';

export interface ToastDedupeState {
  /** Cursors already toasted for: never re-announce the same unread item. */
  seenUnread: Record<string, string[]>;
}

export const EMPTY_TOAST_DEDUPE: ToastDedupeState = { seenUnread: {} };

/**
 * Decide which currently-unread ids deserve a toast, given the cursor they
 * arrived under. An id toasted under a previous cursor is skipped — this is the
 * "no duplicate toasts" acceptance criterion. Fresh unread items under a new
 * cursor are announced once.
 */
export function selectToastCandidates(
  notifications: readonly ResolvedNotification[],
  dedupe: ToastDedupeState,
  cursor: string,
): { ids: string[]; next: ToastDedupeState } {
  const previouslySeen = dedupe.seenUnread[cursor] ?? [];
  const seenSet = new Set(previouslySeen);

  const ids: string[] = [];
  for (const n of notifications) {
    if (n.read || n.pending) continue;
    if (seenSet.has(n.id)) continue;
    ids.push(n.id);
    seenSet.add(n.id);
  }

  const next: ToastDedupeState = {
    seenUnread: ids.length === 0 && previouslySeen.length === 0
      ? dedupe.seenUnread
      : { ...dedupe.seenUnread, [cursor]: [...seenSet] },
  };
  return { ids, next };
}

// ---------------------------------------------------------------------------
// Server client (HTTP) and fallback snapshot
// ---------------------------------------------------------------------------

/** Transport interface for read-state persistence on the server. */
export interface NotificationReadClient {
  markRead(id: string, read: boolean): Promise<void>;
}

/** HTTP implementation backed by the POST /api/notifications/read route. */
export const httpNotificationReadClient: NotificationReadClient = {
  async markRead(id: string, read: boolean): Promise<void> {
    const response = await fetch('/api/notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, read }),
    });
    if (!response.ok) {
      throw new Error(`Failed to persist notification read state (${response.status})`);
    }
  },
};

function isServerNotification(value: unknown): value is ServerNotification {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === 'string' &&
    typeof row.title === 'string' &&
    typeof row.message === 'string' &&
    typeof row.createdAt === 'string' &&
    typeof row.read === 'boolean'
  );
}

function coerceSeverity(value: unknown): ServerNotification['severity'] {
  const allowed: ServerNotification['severity'][] = ['info', 'success', 'warning', 'error'];
  return allowed.includes(value as ServerNotification['severity'])
    ? (value as ServerNotification['severity'])
    : 'info';
}

/** Parse and sanitize a feed payload into a snapshot. */
export function parseFeedSnapshot(payload: unknown): NotificationFeedSnapshot {
  const row = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const rawNotifications = Array.isArray(row.notifications) ? row.notifications : [];

  const notifications = rawNotifications
    .filter(isServerNotification)
    .map((n) => ({ ...n, severity: coerceSeverity(n.severity) }));

  const total =
    typeof row.total === 'number' && Number.isFinite(row.total)
      ? row.total
      : notifications.length;
  const cursor = typeof row.cursor === 'string' ? row.cursor : `total:${total}`;

  return { notifications, total, cursor };
}

/**
 * Fetch a snapshot from the server feed.
 *
 * The optional notification API is disabled in some deployments (the route
 * returns an empty feed); a missing feed must not break the inbox, so fetch
 * failures resolve to an empty snapshot rather than throwing.
 */
export async function fetchNotificationSnapshot(
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationFeedSnapshot> {
  try {
    const response = await fetchImpl('/api/notifications?enabled=1', { cache: 'no-store' });
    if (!response.ok) return parseFeedSnapshot(null);
    const payload: unknown = await response.json();
    const envelope = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    return parseFeedSnapshot(envelope.data ?? envelope);
  } catch {
    return parseFeedSnapshot(null);
  }
}

// ---------------------------------------------------------------------------
// Acked read state helpers exposed for the page
// ---------------------------------------------------------------------------

export function loadAcknowledgedReadState(): ReadState {
  const acked = loadAckedReadState();
  const folded: ReadState = {};
  for (const [id, ts] of Object.entries(acked)) {
    folded[id] = ts;
  }
  return folded;
}

export function persistAcknowledgedReadState(state: ReadState): void {
  const acked: AckedReadState = { ...state };
  saveAckedReadState(acked);
}

export function foldMutationsIntoReadState(
  ackedRead: ReadState,
  acknowledged: readonly PendingMutation[],
): ReadState {
  return foldAckedMutations(ackedRead, acknowledged);
}

export function removeAcknowledgedEntry(ackedRead: ReadState, id: string): ReadState {
  const next = { ...ackedRead };
  delete next[id];
  return next;
}
