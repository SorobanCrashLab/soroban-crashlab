'use client';

import { useMemo, useState } from 'react';
import type { AlertDispatcher, DeadLetterEntry } from './alert-dispatcher';

/**
 * Minimal inspection UI for notification dead-lettered deliveries (#2541).
 * Operators can inspect failures and replay them.
 */
export function DeadLetterQueuePanel({ dispatcher }: { dispatcher: AlertDispatcher }) {
  const [version, setVersion] = useState(0);
  const entries = useMemo(() => dispatcher.deadLetters(), [dispatcher, version]);

  async function replay(id: string) {
    await dispatcher.replayDeadLetter(id);
    setVersion((v) => v + 1);
  }

  return (
    <section aria-label="Notification dead-letter queue">
      <h2>Notification Dead Letters</h2>
      {entries.length === 0 ? (
        <p>No dead-lettered notifications.</p>
      ) : (
        <ul>
          {entries.map((entry: DeadLetterEntry) => (
            <li key={entry.id}>
              <strong>{entry.notification.channel}</strong> {entry.notification.action} — {entry.notification.incident.summary}
              <div>Attempts: {entry.attempts}</div>
              <div>Error: {entry.lastError}</div>
              <div>Failed at: {entry.failedAt}</div>
              <button type="button" onClick={() => void replay(entry.id)}>Replay</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
