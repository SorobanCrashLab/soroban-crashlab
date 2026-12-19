'use client';

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  compareAndSwapCollection,
  compareAndSwapRecord,
  StoreConflictError,
  toStoreConflictView,
  type StoreConflictView,
  type StoreMutationResult,
  type VersionedCollection,
  type VersionedRecord,
} from './optimistic-concurrency';

export type NotificationCategory =
  | 'crashes'
  | 'regressions'
  | 'campaigns'
  | 'mentions'
  | 'integrations'
  | 'system';

export type NotificationState = 'unread' | 'read' | 'archived' | 'snoozed' | 'muted';

export type NotificationPriority = 'low' | 'medium' | 'high' | 'critical';

export interface Notification extends VersionedRecord {
  category: NotificationCategory;
  state: NotificationState;
  priority: NotificationPriority;
  title: string;
  message: string;
  timestamp: Date;
  snoozedUntil?: Date;
  mutedSource?: string;
  actionUrl?: string;
  metadata?: Record<string, unknown>;
}

export type NotificationDraft = Omit<Notification, 'state' | 'version'>;

export interface NotificationConflict {
  readonly operation: string;
  readonly view: StoreConflictView;
}

export type NotificationMutationResult =
  | StoreMutationResult<Notification>
  | StoreMutationResult<Notification[]>
  | StoreMutationResult<void>;

type PendingMutation =
  | { readonly kind: 'add'; readonly notification: NotificationDraft; readonly expectedRevision: number }
  | { readonly kind: 'markAsRead'; readonly id: string; readonly expectedVersion: number }
  | { readonly kind: 'markAllAsRead'; readonly expectedRevision: number }
  | { readonly kind: 'archive'; readonly id: string; readonly expectedVersion: number }
  | { readonly kind: 'snooze'; readonly id: string; readonly until: Date; readonly expectedVersion: number }
  | { readonly kind: 'mute'; readonly id: string; readonly source: string; readonly expectedRevision: number }
  | { readonly kind: 'unmute'; readonly id: string; readonly expectedRevision: number }
  | { readonly kind: 'deleteNotification'; readonly id: string; readonly expectedVersion: number };

interface NotificationContextValue {
  notifications: Notification[];
  unreadCount: number;
  revision: number;
  conflict: NotificationConflict | null;

  clearConflict: () => void;
  retryConflict: () => NotificationMutationResult | undefined;

  addNotification: (
    notification: NotificationDraft,
    expectedRevision: number,
  ) => StoreMutationResult<Notification>;
  markAsRead: (id: string, expectedVersion: number) => StoreMutationResult<Notification>;
  markAllAsRead: (expectedRevision: number) => StoreMutationResult<Notification[]>;
  archive: (id: string, expectedVersion: number) => StoreMutationResult<Notification>;
  snooze: (
    id: string,
    until: Date,
    expectedVersion: number,
  ) => StoreMutationResult<Notification>;
  mute: (
    id: string,
    source: string,
    expectedRevision: number,
  ) => StoreMutationResult<Notification[]>;
  unmute: (id: string, expectedRevision: number) => StoreMutationResult<Notification[]>;
  deleteNotification: (
    id: string,
    expectedVersion: number,
  ) => StoreMutationResult<void>;

  getByCategory: (category: NotificationCategory) => Notification[];
  getByState: (state: NotificationState) => Notification[];
  getUnread: () => Notification[];
}

const NotificationContext = createContext<NotificationContextValue | null>(null);

const EMPTY_STATE: VersionedCollection<Notification> = { revision: 0, items: [] };

function isMutedSource(items: readonly Notification[], source: unknown): boolean {
  return items.some(
    (notification) => notification.state === 'muted' && notification.mutedSource === source,
  );
}

export function NotificationProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<VersionedCollection<Notification>>(EMPTY_STATE);
  const stateRef = useRef(state);
  const [conflict, setConflict] = useState<NotificationConflict | null>(null);
  const pendingRef = useRef<PendingMutation | null>(null);

  const commit = useCallback((next: VersionedCollection<Notification>) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const recordMutation = useCallback(
    (
      pending: PendingMutation,
      id: string,
      expectedVersion: number,
      update: (current: Notification) => Notification,
    ): StoreMutationResult<Notification> => {
      const result = compareAndSwapRecord(stateRef.current, id, expectedVersion, update);
      if (result.error) {
        pendingRef.current = pending;
        setConflict({ operation: pending.kind, view: toStoreConflictView(result.error) });
        return {
          ok: false,
          error: result.error,
          revision: stateRef.current.revision,
        };
      }
      commit(result.state);
      pendingRef.current = null;
      setConflict(null);
      return {
        ok: true,
        value: result.value as Notification,
        revision: result.state.revision,
      };
    },
    [commit],
  );

  const collectionMutation = useCallback(
    (
      pending: PendingMutation,
      expectedRevision: number,
      update: (items: readonly Notification[]) => readonly Notification[],
    ): StoreMutationResult<Notification[]> => {
      const result = compareAndSwapCollection(stateRef.current, expectedRevision, update);
      if (result.error) {
        pendingRef.current = pending;
        setConflict({ operation: pending.kind, view: toStoreConflictView(result.error) });
        return {
          ok: false,
          error: result.error,
          revision: stateRef.current.revision,
        };
      }
      commit(result.state);
      pendingRef.current = null;
      setConflict(null);
      return {
        ok: true,
        value: [...(result.value ?? [])],
        revision: result.state.revision,
      };
    },
    [commit],
  );

  const addNotification = useCallback(
    (draft: NotificationDraft, expectedRevision: number): StoreMutationResult<Notification> => {
      const pending: PendingMutation = {
        kind: 'add',
        notification: draft,
        expectedRevision,
      };
      const result = collectionMutation(pending, expectedRevision, (items) => {
        const muted = isMutedSource(items, draft.metadata?.source);
        const notification: Notification = {
          ...draft,
          state: muted ? 'muted' : 'unread',
          version: 1,
          timestamp: draft.timestamp ?? new Date(),
        };
        return [notification, ...items];
      });
      if (!result.ok) return result;
      return {
        ok: true,
        value: result.value[0] as Notification,
        revision: result.revision,
      };
    },
    [collectionMutation],
  );

  const markAsRead = useCallback(
    (id: string, expectedVersion: number): StoreMutationResult<Notification> =>
      recordMutation(
        { kind: 'markAsRead', id, expectedVersion },
        id,
        expectedVersion,
        (current) => ({
          ...current,
          state: current.state === 'unread' ? 'read' : current.state,
          version: current.version + 1,
        }),
      ),
    [recordMutation],
  );

  const markAllAsRead = useCallback(
    (expectedRevision: number): StoreMutationResult<Notification[]> =>
      collectionMutation({ kind: 'markAllAsRead', expectedRevision }, expectedRevision, (items) =>
        items.map((notification) =>
          notification.state === 'unread'
            ? { ...notification, state: 'read' as const, version: notification.version + 1 }
            : notification,
        ),
      ),
    [collectionMutation],
  );

  const archive = useCallback(
    (id: string, expectedVersion: number): StoreMutationResult<Notification> =>
      recordMutation(
        { kind: 'archive', id, expectedVersion },
        id,
        expectedVersion,
        (current) => ({
          ...current,
          state: 'archived',
          version: current.version + 1,
        }),
      ),
    [recordMutation],
  );

  const snooze = useCallback(
    (id: string, until: Date, expectedVersion: number): StoreMutationResult<Notification> =>
      recordMutation(
        { kind: 'snooze', id, until, expectedVersion },
        id,
        expectedVersion,
        (current) => ({
          ...current,
          state: 'snoozed',
          snoozedUntil: until,
          version: current.version + 1,
        }),
      ),
    [recordMutation],
  );

  const mute = useCallback(
    (id: string, source: string, expectedRevision: number): StoreMutationResult<Notification[]> =>
      collectionMutation(
        { kind: 'mute', id, source, expectedRevision },
        expectedRevision,
        (items) =>
          items.map((notification) =>
            notification.id === id || notification.metadata?.source === source
              ? {
                  ...notification,
                  state: 'muted' as const,
                  mutedSource: source,
                  version: notification.version + 1,
                }
              : notification,
          ),
      ),
    [collectionMutation],
  );

  const unmute = useCallback(
    (id: string, expectedRevision: number): StoreMutationResult<Notification[]> => {
      const target = stateRef.current.items.find((notification) => notification.id === id);
      if (!target || target.state !== 'muted' || !target.mutedSource) {
        const error = new StoreConflictError(id, target?.version ?? -1, target?.version ?? -1);
        pendingRef.current = { kind: 'unmute', id, expectedRevision };
        setConflict({ operation: 'unmute', view: toStoreConflictView(error) });
        return { ok: false, error, revision: stateRef.current.revision };
      }
      return collectionMutation(
        { kind: 'unmute', id, expectedRevision },
        expectedRevision,
        (items) =>
          items.map((notification) =>
            notification.mutedSource === target.mutedSource
              ? {
                  ...notification,
                  state: 'unread' as const,
                  mutedSource: undefined,
                  version: notification.version + 1,
                }
              : notification,
          ),
      );
    },
    [collectionMutation],
  );

  const deleteNotification = useCallback(
    (id: string, expectedVersion: number): StoreMutationResult<void> => {
      const pending: PendingMutation = { kind: 'deleteNotification', id, expectedVersion };
      const current = stateRef.current.items.find((notification) => notification.id === id);
      if (!current || current.version !== expectedVersion) {
        const error = new StoreConflictError(id, expectedVersion, current?.version ?? -1);
        pendingRef.current = pending;
        setConflict({ operation: pending.kind, view: toStoreConflictView(error) });
        return { ok: false, error, revision: stateRef.current.revision };
      }
      const result = compareAndSwapCollection(
        stateRef.current,
        stateRef.current.revision,
        (items) => items.filter((notification) => notification.id !== id),
      );
      if (result.error) {
        pendingRef.current = pending;
        setConflict({ operation: pending.kind, view: toStoreConflictView(result.error) });
        return { ok: false, error: result.error, revision: stateRef.current.revision };
      }
      commit(result.state);
      pendingRef.current = null;
      setConflict(null);
      return { ok: true, value: undefined, revision: result.state.revision };
    },
    [commit],
  );

  const clearConflict = useCallback(() => {
    pendingRef.current = null;
    setConflict(null);
  }, []);

  const retryConflict = useCallback((): NotificationMutationResult | undefined => {
    const pending = pendingRef.current;
    if (!pending) return undefined;
    const current = stateRef.current;

    switch (pending.kind) {
      case 'add':
        return addNotification(pending.notification, current.revision);
      case 'markAsRead':
        return markAsRead(
          pending.id,
          current.items.find((notification) => notification.id === pending.id)?.version ?? -1,
        );
      case 'markAllAsRead':
        return markAllAsRead(current.revision);
      case 'archive':
        return archive(
          pending.id,
          current.items.find((notification) => notification.id === pending.id)?.version ?? -1,
        );
      case 'snooze':
        return snooze(
          pending.id,
          pending.until,
          current.items.find((notification) => notification.id === pending.id)?.version ?? -1,
        );
      case 'mute':
        return mute(pending.id, pending.source, current.revision);
      case 'unmute':
        return unmute(pending.id, current.revision);
      case 'deleteNotification':
        return deleteNotification(
          pending.id,
          current.items.find((notification) => notification.id === pending.id)?.version ?? -1,
        );
    }
  }, [addNotification, archive, deleteNotification, markAllAsRead, markAsRead, mute, snooze, unmute]);

  const notifications = useMemo(() => [...state.items], [state.items]);
  const unreadCount = useMemo(
    () => state.items.filter((notification) => notification.state === 'unread').length,
    [state.items],
  );

  const getByCategory = useCallback(
    (category: NotificationCategory) =>
      state.items.filter((notification) => notification.category === category),
    [state.items],
  );

  const getByState = useCallback(
    (status: NotificationState) =>
      state.items.filter((notification) => notification.state === status),
    [state.items],
  );

  const getUnread = useCallback(
    () => state.items.filter((notification) => notification.state === 'unread'),
    [state.items],
  );

  const value = useMemo<NotificationContextValue>(
    () => ({
      notifications,
      unreadCount,
      revision: state.revision,
      conflict,
      clearConflict,
      retryConflict,
      addNotification,
      markAsRead,
      markAllAsRead,
      archive,
      snooze,
      mute,
      unmute,
      deleteNotification,
      getByCategory,
      getByState,
      getUnread,
    }),
    [
      notifications,
      unreadCount,
      state.revision,
      conflict,
      clearConflict,
      retryConflict,
      addNotification,
      markAsRead,
      markAllAsRead,
      archive,
      snooze,
      mute,
      unmute,
      deleteNotification,
      getByCategory,
      getByState,
      getUnread,
    ],
  );

  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>;
}

export function useNotifications(): NotificationContextValue {
  const context = useContext(NotificationContext);
  if (!context) {
    throw new Error('useNotifications must be used within a NotificationProvider');
  }
  return context;
}
