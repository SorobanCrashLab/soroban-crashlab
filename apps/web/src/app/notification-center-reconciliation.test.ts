import { describe, it, expect } from 'vitest';
import {
  applyOptimisticToggle,
  acknowledgeMutation,
  dropMutation,
  enqueueMutation,
  fetchNotificationSnapshot,
  flushMutations,
  foldAckedMutations,
  foldMutationsIntoReadState,
  parseFeedSnapshot,
  reconcileNotifications,
  rollbackMutation,
  selectToastCandidates,
  type NotificationFeedSnapshot,
  type NotificationReadClient,
  type PendingMutation,
  type ResolvedNotification,
  type ServerNotification,
} from './notification-center-reconciliation';

function makeServerNotification(overrides: Partial<ServerNotification> = {}): ServerNotification {
  return {
    id: 'n-1',
    title: 'Run failed',
    message: 'Run 2847 crashed',
    severity: 'error',
    createdAt: '2026-12-17T10:00:00.000Z',
    read: false,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<NotificationFeedSnapshot> = {}): NotificationFeedSnapshot {
  return {
    notifications: [makeServerNotification()],
    total: 1,
    cursor: 'cursor-1',
    ...overrides,
  };
}

describe('notification center reconciliation (#2517)', () => {
  it('keeps an optimistic read masked while its mutation is pending', () => {
    const snapshot = makeSnapshot();
    const pending = applyOptimisticToggle([], 'n-1', true, 1000);

    const result = reconcileNotifications(snapshot, pending, {});
    const item = result.notifications.find((n) => n.id === 'n-1');

    expect(item?.read).toBe(true);
    expect(item?.serverRead).toBe(false);
    expect(item?.pending).toBe(true);
  });

  it('rolls the optimistic flag back once the mutation is dropped', () => {
    const snapshot = makeSnapshot();
    let pending = applyOptimisticToggle([], 'n-1', true, 1000);
    pending = dropMutation(pending, 'n-1');

    const result = reconcileNotifications(snapshot, pending, {});
    const item = result.notifications.find((n) => n.id === 'n-1');

    expect(item?.read).toBe(false);
    expect(item?.pending).toBe(false);
  });

  it('keeps acknowledged reads read when a lagging poll reports unread', () => {
    const snapshot = makeSnapshot({ cursor: 'cursor-2' });
    const ackedRead = { 'n-1': 900 };

    const result = reconcileNotifications(snapshot, [], ackedRead);
    const item = result.notifications.find((n) => n.id === 'n-1');

    expect(item?.read).toBe(true);
    expect(item?.serverRead).toBe(false);
    expect(result.cursor).toBe('cursor-2');
  });

  it('lets the server win when it reports an acknowledged item read again', () => {
    const snapshot = makeSnapshot({
      notifications: [makeServerNotification({ read: true })],
    });

    const result = reconcileNotifications(snapshot, [], { 'n-1': 900 });
    expect(result.notifications[0].read).toBe(true);
    expect(result.notifications[0].serverRead).toBe(true);
  });

  it('replaces a pending mutation when the same item toggles twice', () => {
    let pending = enqueueMutation([], 'n-1', true, 1000);
    pending = enqueueMutation(pending, 'n-1', false, 2000);

    expect(pending).toHaveLength(1);
    expect(pending[0].read).toBe(false);
    expect(pending[0].queuedAt).toBe(2000);
  });

  it('flushes mutations in order and keeps failed ones queued', async () => {
    const calls: Array<[string, boolean]> = [];
    const client: NotificationReadClient = {
      async markRead(id, read) {
        calls.push([id, read]);
        if (id === 'n-fail') throw new Error('offline');
      },
    };

    const pending: PendingMutation[] = [
      { id: 'n-1', read: true, queuedAt: 1000 },
      { id: 'n-fail', read: true, queuedAt: 2000 },
    ];

    const outcome = await flushMutations(pending, client);

    expect(calls).toEqual([['n-1', true], ['n-fail', true]]);
    expect(outcome.acknowledged.map((m) => m.id)).toEqual(['n-1']);
    expect(outcome.failed.map((m) => m.id)).toEqual(['n-fail']);
    expect(outcome.remaining.map((m) => m.id)).toEqual(['n-fail']);
  });

  it('acknowledges mutations by removing them from the queue', () => {
    const pending = applyOptimisticToggle(applyOptimisticToggle([], 'a', true, 1), 'b', true, 2);
    const remaining = acknowledgeMutation(pending, 'a');

    expect(remaining.map((m) => m.id)).toEqual(['b']);
  });

  it('folds acknowledged mutations into persisted read state', () => {
    const base = { kept: 1 };
    const folded = foldMutationsIntoReadState(base, [
      { id: 'n-1', read: true, queuedAt: 50 },
      { id: 'n-2', read: false, queuedAt: 60 },
    ]);

    expect(folded['n-1']).toBe(50);
    expect(folded['n-2']).toBeUndefined();
    expect(folded.kept).toBe(1);
  });

  it('prefers the newer timestamp when folding a re-read item', () => {
    const folded = foldAckedMutations({ 'n-1': 500 }, [
      { id: 'n-1', read: true, queuedAt: 100 },
    ]);
    expect(folded['n-1']).toBe(500);
  });

  it('rolls back both overlay layers on final failure', () => {
    const pending = applyOptimisticToggle([], 'n-1', true, 1000);
    const rolledBack = rollbackMutation(pending, { 'n-1': 1000 }, 'n-1');

    expect(rolledBack.pending).toHaveLength(0);
    expect(rolledBack.ackedRead['n-1']).toBeUndefined();
  });

  it('toasts each fresh unread item only once per cursor', () => {
    const snapshot = makeSnapshot({
      notifications: [
        makeServerNotification({ id: 'a', read: false }),
        makeServerNotification({ id: 'b', read: false }),
      ],
    });
    const resolved = reconcileNotifications(snapshot, [], {});

    const first = selectToastCandidates(resolved.notifications, { seenUnread: {} }, 'cursor-1');
    expect(first.ids).toEqual(['a', 'b']);

    const second = selectToastCandidates(resolved.notifications, first.next, 'cursor-1');
    expect(second.ids).toEqual([]);
    expect(second.next.seenUnread['cursor-1']).toEqual(['a', 'b']);
  });

  it('does not toast items covered by a pending optimistic read', () => {
    const snapshot = makeSnapshot();
    const pending = applyOptimisticToggle([], 'n-1', true, 1);
    const resolved = reconcileNotifications(snapshot, pending, {});

    const outcome = selectToastCandidates(resolved.notifications, { seenUnread: {} }, 'cursor-1');
    expect(outcome.ids).toEqual([]);
  });

  it('sanitizes malformed feed payloads into an empty snapshot', () => {
    const snapshot = parseFeedSnapshot({ notifications: [{ id: 3 }, null, 'nope'] });
    expect(snapshot.notifications).toEqual([]);
    expect(snapshot.total).toBe(0);
    expect(snapshot.cursor).toBe('total:0');
  });

  it('coerces unknown severities to info and stamps a cursor when missing', () => {
    const snapshot = parseFeedSnapshot({
      notifications: [
        {
          id: 'x',
          title: 't',
          message: 'm',
          createdAt: '2026-12-17T10:00:00.000Z',
          read: false,
          severity: 'nonsense',
        },
      ],
      total: 'NaN-tolerant',
    });

    expect(snapshot.notifications[0].severity).toBe('info');
    expect(snapshot.total).toBe(1);
    expect(snapshot.cursor).toBe('total:1');
  });

  it('resolves fetch failures to an empty snapshot instead of throwing', async () => {
    const failingFetch = (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;

    const snapshot = await fetchNotificationSnapshot(failingFetch);
    expect(snapshot.notifications).toEqual([]);
    expect(snapshot.cursor).toBe('total:0');
  });

  it('resolves non-ok responses to an empty snapshot', async () => {
    const notOkFetch = (async () => ({ ok: false, json: async () => ({}) })) as unknown as typeof fetch;
    const snapshot = await fetchNotificationSnapshot(notOkFetch);
    expect(snapshot.notifications).toEqual([]);
  });

  it('unwraps the success envelope the API route returns', async () => {
    const payload = {
      data: {
        notifications: [makeServerNotification({ id: 'wrapped', read: true })],
        total: 1,
        cursor: 'cursor-9',
      },
      total: 1,
    };
    const okFetch = (async () => ({
      ok: true,
      json: async () => payload,
    })) as unknown as typeof fetch;

    const snapshot = await fetchNotificationSnapshot(okFetch);
    expect(snapshot.cursor).toBe('cursor-9');
    expect(snapshot.notifications[0].id).toBe('wrapped');
    expect(snapshot.notifications[0].read).toBe(true);
  });

  it('keeps resolved items serialisable for React state', () => {
    const resolved: ResolvedNotification = {
      ...makeServerNotification(),
      serverRead: false,
      pending: true,
    };
    expect(JSON.parse(JSON.stringify(resolved)).id).toBe('n-1');
  });
});
