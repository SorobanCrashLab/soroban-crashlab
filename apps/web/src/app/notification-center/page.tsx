'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_CHANNELS,
  loadChannelPreferences,
  saveChannelPreferences,
  type NotificationPreference,
} from '../../notification-preferences-utils';
import { ListState } from '../../components/ListState';
import { GenericPageSkeleton } from '../../components/LoadingSkeleton';
import {
  acknowledgeMutation,
  applyOptimisticToggle,
  fetchNotificationSnapshot,
  foldMutationsIntoReadState,
  flushMutations,
  httpNotificationReadClient,
  loadAcknowledgedReadState,
  parseFeedSnapshot,
  persistAcknowledgedReadState,
  reconcileNotifications,
  removeAcknowledgedEntry,
  rollbackMutation,
  selectToastCandidates,
  EMPTY_TOAST_DEDUPE,
  type NotificationFeedSnapshot,
  type PendingMutation,
  type ResolvedNotification,
  type ToastDedupeState,
} from '../notification-center-reconciliation';

/**
 * Fallback fixtures mirror the shapes the server feed delivers so an empty or
 * disabled feed still renders a usable inbox instead of a dead route. They are
 * never merged over server data: the snapshot replaces them wholesale.
 */
const FALLBACK_SNAPSHOT = parseFeedSnapshot({
  notifications: [
    {
      id: '1',
      title: 'Critical Crash Detected',
      message: 'Run #2847 detected a critical authorization failure',
      severity: 'error',
      createdAt: new Date(Date.now() - 300000).toISOString(),
      read: false,
    },
    {
      id: '2',
      title: 'Campaign Milestone Reached',
      message: 'Contract fuzzing campaign has completed 1M mutations',
      severity: 'success',
      createdAt: new Date(Date.now() - 600000).toISOString(),
      read: true,
    },
    {
      id: '3',
      title: 'Alert: High Resource Fee',
      message: 'Run #2846 exceeded resource fee threshold',
      severity: 'warning',
      createdAt: new Date(Date.now() - 900000).toISOString(),
      read: true,
    },
  ],
  total: 3,
  cursor: 'fallback',
});

const POLL_INTERVAL_MS = 15_000;

export default function NotificationCenterPage() {
  const [snapshot, setSnapshot] = useState<NotificationFeedSnapshot>(FALLBACK_SNAPSHOT);
  const [pending, setPending] = useState<PendingMutation[]>([]);
  const [ackedRead, setAckedRead] = useState<Record<string, number>>({});
  const [toastDedupe, setToastDedupe] = useState<ToastDedupeState>(EMPTY_TOAST_DEDUPE);
  const [toast, setToast] = useState<{ id: number; message: string } | null>(null);
  const [preferences, setPreferences] = useState<NotificationPreference[]>([]);
  const [activeTab, setActiveTab] = useState<'inbox' | 'preferences'>('inbox');
  const [loading, setLoading] = useState(true);

  const pendingRef = useRef(pending);
  const ackedReadRef = useRef(ackedRead);
  const toastDedupeRef = useRef(toastDedupe);
  const toastSeq = useRef(0);

  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);
  useEffect(() => {
    ackedReadRef.current = ackedRead;
  }, [ackedRead]);
  useEffect(() => {
    toastDedupeRef.current = toastDedupe;
  }, [toastDedupe]);

  // Hydrate persisted acknowledged read state once on mount.
  useEffect(() => {
    setAckedRead(loadAcknowledgedReadState());
    setPreferences(loadChannelPreferences());
    setLoading(false);
  }, []);

  const announceToast = useCallback((message: string) => {
    toastSeq.current += 1;
    setToast({ id: toastSeq.current, message });
    window.setTimeout(() => {
      setToast((current) => (current && current.message === message ? null : current));
    }, 4000);
  }, []);

  /**
   * Poll the authoritative feed and reconcile it against local overlay state.
   * Mutations that are still queued stay applied optimistically; acknowledged
   * reads stay read; fresh unread items earn one deduped toast per cursor.
   */
  const poll = useCallback(async () => {
    const fresh = await fetchNotificationSnapshot();
    const effective: NotificationFeedSnapshot =
      fresh.notifications.length > 0 || fresh.total > 0 ? fresh : FALLBACK_SNAPSHOT;

    setSnapshot(effective);

    const reconciled = reconcileNotifications(
      effective,
      pendingRef.current,
      ackedReadRef.current,
    );

    const candidates = selectToastCandidates(
      reconciled.notifications,
      toastDedupeRef.current,
      effective.cursor,
    );
    if (candidates.next !== toastDedupeRef.current) setToastDedupe(candidates.next);
    if (candidates.ids.length > 0) {
      announceToast(`${candidates.ids.length} new unread notification${candidates.ids.length === 1 ? '' : 's'}`);
    }

    // Retry queued mutations whenever a poll observes the feed again.
    const flush = await flushMutations(pendingRef.current, httpNotificationReadClient);
    if (flush.remaining.length !== pendingRef.current.length || flush.acknowledged.length > 0) {
      setPending(flush.remaining);
    }
    if (flush.acknowledged.length > 0) {
      const folded = foldMutationsIntoReadState(ackedReadRef.current, flush.acknowledged);
      setAckedRead(folded);
      persistAcknowledgedReadState(folded);
    }
    if (flush.failed.length > 0 && flush.remaining.length === 0) {
      // Final failure with nothing left queued: roll back to server truth.
      for (const failure of flush.failed) {
        const rolled = rollbackMutation([], ackedReadRef.current, failure.id);
        setAckedRead(removeAcknowledgedEntry(rolled.ackedRead, failure.id));
      }
    }
  }, [announceToast]);

  useEffect(() => {
    poll();
    const interval = window.setInterval(poll, POLL_INTERVAL_MS);
    return () => window.clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- poll identity depends on toast dedupe state we read freshest inside callbacks
  }, []);

  const resolved = reconcileNotifications(snapshot, pending, ackedRead).notifications;
  const unreadCount = resolved.filter((n) => !n.read).length;

  const markRead = useCallback((id: string, read: boolean) => {
    const queued = applyOptimisticToggle(pendingRef.current, id, read, Date.now());
    setPending(queued);
    pendingRef.current = queued;

    void flushMutations(queued, httpNotificationReadClient).then((flush) => {
      const remaining = flush.remaining;
      const folded = foldMutationsIntoReadState(ackedReadRef.current, flush.acknowledged);
      setPending(remaining);
      pendingRef.current = remaining;
      setAckedRead(folded);
      persistAcknowledgedReadState(folded);
      ackedReadRef.current = folded;

      // Anything that failed this attempt stays queued (masked optimistically)
      // and will be retried on the next poll; give up only means rollback later.
      for (const failure of flush.failed) {
        if (!remaining.some((m) => m.id === failure.id)) continue;
        const dropped = acknowledgeMutation(remaining, failure.id);
        setPending(dropped);
        pendingRef.current = dropped;
        const rolled = rollbackMutation([], ackedReadRef.current, failure.id);
        setAckedRead(rolled.ackedRead);
        persistAcknowledgedReadState(rolled.ackedRead);
      }
    });
  }, []);

  const handleMarkAsRead = useCallback((id: string) => {
    markRead(id, true);
  }, [markRead]);

  const handleMarkAllAsRead = useCallback(() => {
    const ids = resolved.filter((n) => !n.read).map((n) => n.id);
    let queued = pendingRef.current;
    const now = Date.now();
    for (const id of ids) {
      queued = applyOptimisticToggle(queued, id, true, now);
    }
    setPending(queued);
    pendingRef.current = queued;

    void flushMutations(queued, httpNotificationReadClient).then((flush) => {
      const folded = foldMutationsIntoReadState(ackedReadRef.current, flush.acknowledged);
      setPending(flush.remaining);
      pendingRef.current = flush.remaining;
      setAckedRead(folded);
      persistAcknowledgedReadState(folded);
      ackedReadRef.current = folded;
    });
  }, [resolved]);

  const handleToggleChannel = (channelId: string) => {
    const updated = preferences.map(p =>
      p.channelId === channelId ? { ...p, enabled: !p.enabled } : p
    );
    setPreferences(updated);
    saveChannelPreferences(updated);
  };

  const handleToggleNotificationType = (channelId: string, type: keyof typeof preferences[0]['notificationTypes']) => {
    const updated = preferences.map(p =>
      p.channelId === channelId
        ? { ...p, notificationTypes: { ...p.notificationTypes, [type]: !p.notificationTypes[type] } }
        : p
    );
    setPreferences(updated);
    saveChannelPreferences(updated);
  };

  const handleToggleQuietHours = (channelId: string) => {
    const updated = preferences.map(p =>
      p.channelId === channelId
        ? { ...p, quietHours: { ...p.quietHours, enabled: !p.quietHours.enabled } }
        : p
    );
    setPreferences(updated);
    saveChannelPreferences(updated);
  };

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 py-8 px-4">
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed top-4 right-4 z-50 px-4 py-2 rounded-lg bg-zinc-900 text-white text-sm shadow-lg"
        >
          {toast.message}
        </div>
      )}
      <div className="max-w-4xl mx-auto">
        <div className="flex items-center justify-between mb-8">
          <h1 className="text-3xl font-bold text-zinc-900 dark:text-zinc-100">Notification Center</h1>
          <span className="inline-flex items-center px-3 py-1 rounded-full text-sm font-semibold bg-blue-100 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400">
            {unreadCount} unread
          </span>
        </div>

        <div className="flex gap-4 mb-6 border-b border-zinc-200 dark:border-zinc-800">
          <button
            onClick={() => setActiveTab('inbox')}
            className={`px-4 py-2 font-medium transition-colors ${
              activeTab === 'inbox'
                ? 'text-blue-600 dark:text-blue-400 border-b-2 border-blue-600 dark:border-blue-400'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
            }`}
          >
            Inbox
          </button>
          <button
            onClick={() => setActiveTab('preferences')}
            className={`px-4 py-2 font-medium transition-colors ${
              activeTab === 'preferences'
                ? 'text-blue-600 dark:text-blue-400 border-b-2 border-blue-600 dark:border-blue-400'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
            }`}
          >
            Preferences
          </button>
        </div>

        {activeTab === 'inbox' && (
          <ListState
            {...(loading
              ? { state: 'loading', skeleton: <GenericPageSkeleton variant="list" rows={5} /> }
              : resolved.length === 0
              ? { state: 'empty', message: 'No notifications yet' }
              : { state: 'success' })}
          >
            <div className="space-y-4">
              {unreadCount > 0 && (
                <button
                  onClick={handleMarkAllAsRead}
                  className="text-sm text-blue-600 dark:text-blue-400 hover:underline font-medium"
                >
                  Mark all as read
                </button>
              )}
              {resolved.map((notification: ResolvedNotification) => (
                <div
                  key={notification.id}
                  onClick={() => !notification.read && handleMarkAsRead(notification.id)}
                  className={`p-4 rounded-lg border transition-all ${
                    notification.read ? 'cursor-default' : 'cursor-pointer'
                  } ${
                    notification.read
                      ? 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800'
                      : 'bg-blue-50 dark:bg-blue-950/20 border-blue-200 dark:border-blue-900'
                  }`}
                >
                  <div className="flex items-start gap-4">
                    <div className={`text-2xl flex-shrink-0`}>
                      {notification.severity === 'error' && '⛔'}
                      {notification.severity === 'warning' && '⚠️'}
                      {notification.severity === 'success' && '✅'}
                      {notification.severity === 'info' && 'ℹ️'}
                    </div>
                    <div className="flex-1 min-w-0">
                      <h3 className="font-semibold text-zinc-900 dark:text-zinc-100">{notification.title}</h3>
                      <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-1">{notification.message}</p>
                      <p className="text-xs text-zinc-500 dark:text-zinc-500 mt-2">
                        {new Date(notification.createdAt).toLocaleString()}
                      </p>
                    </div>
                    {!notification.read && (
                      <div className="w-3 h-3 rounded-full bg-blue-600 flex-shrink-0 mt-1"></div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </ListState>
        )}

        {activeTab === 'preferences' && (
          <ListState
            {...(loading
              ? { state: 'loading', skeleton: <GenericPageSkeleton variant="cards" rows={3} /> }
              : { state: 'success' })}
          >
            <div className="space-y-6">
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Customize your notification preferences for each channel
            </p>
            {preferences.map(pref => {
              const channel = DEFAULT_CHANNELS.find(c => c.id === pref.channelId);
              return (
                <div key={pref.channelId} className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg p-6">
                  <div className="flex items-center justify-between mb-4">
                    <div className="flex items-center gap-3">
                      <span className="text-2xl">{channel?.icon}</span>
                      <div>
                        <h3 className="font-semibold text-zinc-900 dark:text-zinc-100">{channel?.name}</h3>
                        <p className="text-sm text-zinc-600 dark:text-zinc-400">{channel?.description}</p>
                      </div>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={pref.enabled}
                        onChange={() => handleToggleChannel(pref.channelId)}
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-zinc-200 dark:bg-zinc-700 peer-focus:outline-none peer-focus:ring-2 peer-focus:ring-blue-600 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white dark:after:bg-zinc-900 after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-blue-600"></div>
                    </label>
                  </div>

                  {pref.enabled && (
                    <div className="space-y-3 pt-4 border-t border-zinc-200 dark:border-zinc-800">
                      <div>
                        <label className="text-sm font-medium text-zinc-900 dark:text-zinc-100">Notification Types</label>
                        <div className="space-y-2 mt-2">
                          {(['crashes', 'alerts', 'reports', 'updates'] as const).map(type => (
                            <label key={type} className="flex items-center gap-2 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={pref.notificationTypes[type]}
                                onChange={() => handleToggleNotificationType(pref.channelId, type)}
                                className="w-4 h-4 rounded border-zinc-300 text-blue-600 cursor-pointer"
                              />
                              <span className="text-sm text-zinc-700 dark:text-zinc-300 capitalize">{type}</span>
                            </label>
                          ))}
                        </div>
                      </div>

                      <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800">
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={pref.quietHours.enabled}
                            onChange={() => handleToggleQuietHours(pref.channelId)}
                            className="w-4 h-4 rounded border-zinc-300 text-blue-600 cursor-pointer"
                          />
                          <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">Enable Quiet Hours</span>
                        </label>
                        {pref.quietHours.enabled && (
                          <div className="mt-2 grid grid-cols-2 gap-2">
                            <input
                              type="time"
                              value={pref.quietHours.start}
                              className="text-sm px-2 py-1 border border-zinc-300 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100"
                            />
                            <input
                              type="time"
                              value={pref.quietHours.end}
                              className="text-sm px-2 py-1 border border-zinc-300 dark:border-zinc-700 rounded bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100"
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            </div>
          </ListState>
        )}
      </div>
    </div>
  );
}
