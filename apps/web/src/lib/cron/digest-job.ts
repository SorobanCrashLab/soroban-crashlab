import {
  getUnprocessedEvents,
  markEventAsProcessed,
  getNotificationPreference,
  createDigestEmail,
  markDigestAsSent,
} from '../storage/notification-store';
import { DigestFrequency, NotificationEventType } from '../storage/notification-store';
import { parseStrictSchedule, validateTimezone, type ValidatedCronSchedule } from './parser';
import { getZonedParts, nextRun } from './next-run';

export interface DigestJobContext {
  userId: string;
  now: Date;
  frequency: DigestFrequency;
  /** Explicit IANA timezone (defaults to "UTC"; invalid/ambiguous zones throw). */
  timezone?: string;
}

const DIGEST_CRON_BY_FREQUENCY: Readonly<Record<Exclude<DigestFrequency, 'immediate'>, string>> = {
  daily: '0 0 * * *',
  weekly: '0 0 * * 1',
};

export function getDigestSchedule(
  frequency: DigestFrequency,
  timezone = 'UTC',
): Readonly<ValidatedCronSchedule> | null {
  const validatedTz = validateTimezone(timezone);
  if (frequency === 'immediate') {
    return null;
  }
  const cron = DIGEST_CRON_BY_FREQUENCY[frequency];
  if (!cron) {
    return null;
  }
  return parseStrictSchedule(cron, validatedTz);
}

export function getNextDigestRun(
  frequency: DigestFrequency,
  after: Date,
  timezone = 'UTC',
): Date | null {
  const schedule = getDigestSchedule(frequency, timezone);
  if (!schedule) {
    return null;
  }
  return nextRun(schedule, after);
}

export function shouldRunDigestJob(context: DigestJobContext): boolean {
  const schedule = getDigestSchedule(context.frequency, context.timezone ?? 'UTC');
  if (!schedule) {
    return false;
  }

  const parts = getZonedParts(context.now, schedule.timezone);
  const expr = schedule.expression;
  const dayMatches = expr.dayOfWeekRestricted
    ? expr.dayOfWeek.includes(parts.dayOfWeek)
    : expr.dayOfMonthRestricted
      ? expr.dayOfMonth.includes(parts.day)
      : true;

  return (
    expr.month.includes(parts.month) &&
    dayMatches &&
    expr.hour.includes(parts.hour) &&
    expr.minute.includes(parts.minute)
  );
}

export function prepareDigestForUser(userId: string): {
  digest: ReturnType<typeof createDigestEmail> | null;
  unreadEventIds: string[];
} {
  const preference = getNotificationPreference(userId);
  if (!preference) {
    return { digest: null, unreadEventIds: [] };
  }

  const unprocessedEvents = getUnprocessedEvents();
  const filteredEvents = unprocessedEvents.filter((evt) =>
    preference.enabledEventTypes.includes(evt.type as NotificationEventType)
  );

  if (filteredEvents.length === 0) {
    return { digest: null, unreadEventIds: [] };
  }

  const digest = createDigestEmail({
    userId,
    events: filteredEvents,
  });

  return {
    digest,
    unreadEventIds: filteredEvents.map((e) => e.id),
  };
}

export async function sendDigestEmail(
  digestId: string,
  userEmail: string,
  _subject: string,
  _htmlBody: string
): Promise<boolean> {
  try {
    const res = await fetch('/api/integrations/smtp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: userEmail,
        subject: _subject,
        htmlBody: _htmlBody,
      }),
    });

    if (res.ok) {
      markDigestAsSent(digestId);
      return true;
    }

    return false;
  } catch (error) {
    console.error('Failed to send digest email:', error);
    return false;
  }
}

export function markDigestEventsAsProcessed(eventIds: string[]): void {
  for (const id of eventIds) {
    markEventAsProcessed(id);
  }
}
