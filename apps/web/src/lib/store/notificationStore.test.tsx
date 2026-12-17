import '@testing-library/jest-dom';
// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  NotificationProvider,
  useNotifications,
  type NotificationDraft,
} from './notificationStore';
import { STORE_CONFLICT_CODE } from './optimistic-concurrency';

function draft(id: string): NotificationDraft {
  return {
    id,
    category: 'system',
    priority: 'medium',
    title: `Notification ${id}`,
    message: 'Test message',
    timestamp: new Date('2026-01-01T00:00:00.000Z'),
  };
}

function run<T>(fn: () => T): T {
  let value!: T;
  act(() => {
    value = fn();
  });
  return value;
}

function setup() {
  return renderHook(() => useNotifications(), { wrapper: NotificationProvider });
}

describe('notificationStore optimistic concurrency', () => {
  it('rejects a stale record write and retries against the current version', () => {
    const { result } = setup();
    expect(run(() => result.current.addNotification(draft('a'), 0)).ok).toBe(true);

    const stale = run(() => result.current.markAsRead('a', 0));
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error).toMatchObject({
        code: STORE_CONFLICT_CODE,
        resourceId: 'a',
        expectedVersion: 0,
        actualVersion: 1,
        retryable: true,
      });
    }
    expect(result.current.notifications[0].state).toBe('unread');
    expect(result.current.conflict?.view).toMatchObject({
      code: STORE_CONFLICT_CODE,
      resourceId: 'a',
      retryable: true,
    });

    expect(run(() => result.current.retryConflict())?.ok).toBe(true);
    expect(result.current.notifications[0]).toMatchObject({ state: 'read', version: 2 });
    expect(result.current.conflict).toBeNull();
  });

  it('rejects a stale collection write and retries against the current revision', () => {
    const { result } = setup();
    expect(run(() => result.current.addNotification(draft('a'), 0)).ok).toBe(true);
    expect(run(() => result.current.addNotification(draft('b'), 1)).ok).toBe(true);

    const stale = run(() => result.current.markAllAsRead(1));
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error).toMatchObject({
        code: STORE_CONFLICT_CODE,
        resourceId: 'collection',
        expectedVersion: 1,
        actualVersion: 2,
      });
    }
    expect(result.current.notifications.filter((entry) => entry.state === 'read')).toHaveLength(0);

    expect(run(() => result.current.retryConflict())?.ok).toBe(true);
    expect(result.current.notifications.filter((entry) => entry.state === 'read')).toHaveLength(2);
  });

  it('does not silently overwrite a second record mutation on the same notification', () => {
    const { result } = setup();
    expect(run(() => result.current.addNotification(draft('a'), 0)).ok).toBe(true);
    expect(run(() => result.current.markAsRead('a', 1)).ok).toBe(true);

    const staleArchive = run(() => result.current.archive('a', 1));
    expect(staleArchive.ok).toBe(false);
    expect(result.current.notifications[0]).toMatchObject({ state: 'read', version: 2 });

    expect(run(() => result.current.retryConflict())?.ok).toBe(true);
    expect(result.current.notifications[0]).toMatchObject({ state: 'archived', version: 3 });
  });

  it('does not silently drop a concurrent add', () => {
    const { result } = setup();
    expect(run(() => result.current.addNotification(draft('a'), 0)).ok).toBe(true);

    const staleAdd = run(() => result.current.addNotification(draft('b'), 0));
    expect(staleAdd.ok).toBe(false);
    expect(result.current.notifications.map((entry) => entry.id)).toEqual(['a']);

    expect(run(() => result.current.retryConflict())?.ok).toBe(true);
    expect(result.current.notifications.map((entry) => entry.id)).toEqual(['b', 'a']);
    expect(result.current.unreadCount).toBe(2);
  });

  it('clears a conflict without applying the pending mutation', () => {
    const { result } = setup();
    expect(run(() => result.current.addNotification(draft('a'), 0)).ok).toBe(true);
    expect(run(() => result.current.addNotification(draft('b'), 0)).ok).toBe(false);
    expect(result.current.conflict).not.toBeNull();

    run(() => result.current.clearConflict());
    expect(result.current.conflict).toBeNull();
    expect(run(() => result.current.retryConflict())).toBeUndefined();
    expect(result.current.notifications.map((entry) => entry.id)).toEqual(['a']);
  });
});
