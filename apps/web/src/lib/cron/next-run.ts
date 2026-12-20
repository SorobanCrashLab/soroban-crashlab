/**
 * Next-run calculator for a parsed cron expression (#1422, #2532 / HRD-072).
 *
 * Uses the explicit `expr.timezone` on `CronExpression`:
 * - For `UTC`, performs fast direct UTC Date arithmetic.
 * - For any explicit IANA timezone (e.g. `America/New_York`, `Europe/London`,
 *   `Asia/Tokyo`), evaluates wall-clock fields deterministically via
 *   `Intl.DateTimeFormat`, skipping nonexistent spring-forward DST minutes and
 *   deduplicating fall-back repeated wall-clock instants so next-run times are
 *   always predictable and host-timezone-independent.
 */

import type { CronExpression, ValidatedCronSchedule } from './parser';

const MAX_ITERATIONS = 10_000;
const MAX_ZONES_ITERATIONS = 525_600 * 4; // Up to 4 years of minutes in rare leap-year TZ cases

function dayMatchesValues(
  expr: CronExpression,
  dom: number,
  dow: number,
): boolean {
  if (expr.dayOfMonthRestricted && expr.dayOfWeekRestricted) {
    return expr.dayOfMonth.includes(dom) || expr.dayOfWeek.includes(dow);
  }
  if (expr.dayOfMonthRestricted) {
    return expr.dayOfMonth.includes(dom);
  }
  if (expr.dayOfWeekRestricted) {
    return expr.dayOfWeek.includes(dow);
  }
  return true;
}

function dayMatchesUTC(expr: CronExpression, date: Date): boolean {
  return dayMatchesValues(expr, date.getUTCDate(), date.getUTCDay());
}

const WEEKDAY_TO_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

interface ZonedWallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

export function getZonedParts(date: Date, timezone: string): ZonedWallParts {
  const parts = getZonedFormatter(timezone).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dayOfWeek = 0;

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'weekday':
        dayOfWeek = WEEKDAY_TO_INDEX[part.value] ?? 0;
        break;
      default:
        break;
    }
  }

  return { year, month, day, hour, minute, dayOfWeek };
}

function nextRunUTC(expr: CronExpression, after: Date): Date {
  const cursor = new Date(
    Date.UTC(
      after.getUTCFullYear(),
      after.getUTCMonth(),
      after.getUTCDate(),
      after.getUTCHours(),
      after.getUTCMinutes() + 1,
      0,
      0,
    ),
  );

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    if (!expr.month.includes(cursor.getUTCMonth() + 1)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatchesUTC(expr, cursor)) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!expr.hour.includes(cursor.getUTCHours())) {
      cursor.setUTCHours(cursor.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!expr.minute.includes(cursor.getUTCMinutes())) {
      cursor.setUTCMinutes(cursor.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return new Date(cursor.getTime());
  }

  throw new RangeError(
    `Cron expression "${expr.source}" has no matching run within the search horizon.`,
  );
}

function wallClockKey(p: ZonedWallParts): string {
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

function nextRunInTimezone(expr: CronExpression, after: Date, timezone: string): Date {
  // Start at the next whole UTC minute strictly after `after`.
  let cursorMs = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  // Record the wall-clock key at `after` so a fall-back DST repeated hour does
  // not re-fire for the exact same local minute as `after`.
  const afterWallKey = wallClockKey(getZonedParts(after, timezone));

  for (let i = 0; i < MAX_ZONES_ITERATIONS; i++) {
    const candidate = new Date(cursorMs);
    const p = getZonedParts(candidate, timezone);

    if (!expr.month.includes(p.month)) {
      // Snap to an exact 15-minute boundary first so we never skip :00 of the
      // next month, then advance by up to 12 hours when safely away from month end.
      const rem = p.minute % 15;
      if (rem !== 0) {
        cursorMs += (15 - rem) * 60_000;
      } else if (p.day < 27) {
        cursorMs += 12 * 60 * 60_000;
      } else {
        cursorMs += 15 * 60_000;
      }
      continue;
    }

    if (!dayMatchesValues(expr, p.day, p.dayOfWeek)) {
      // Snap to a 15-minute boundary, then advance safely without skipping midnight
      // across any timezone offset or DST boundary.
      const rem = p.minute % 15;
      if (rem !== 0) {
        cursorMs += (15 - rem) * 60_000;
      } else if (p.hour < 22) {
        cursorMs += 60 * 60_000;
      } else {
        cursorMs += 15 * 60_000;
      }
      continue;
    }

    if (!expr.hour.includes(p.hour)) {
      // Every IANA timezone offset is a multiple of 15 minutes; stepping to the
      // next 15-minute mark never skips minute 0 of the next local hour.
      const stepMin = 15 - (p.minute % 15);
      cursorMs += stepMin * 60_000;
      continue;
    }

    if (!expr.minute.includes(p.minute)) {
      cursorMs += 60_000;
      continue;
    }

    // Deduplicate fall-back DST repeated wall-clock minute if `after` was already
    // on the first occurrence of this same local wall time.
    if (wallClockKey(p) === afterWallKey) {
      cursorMs += 60_000;
      continue;
    }

    return candidate;
  }

  throw new RangeError(
    `Cron expression "${expr.source}" (${timezone}) has no matching run within the search horizon.`,
  );
}

function unwrapExpression(target: CronExpression | ValidatedCronSchedule): CronExpression {
  return 'expression' in target ? target.expression : target;
}

/**
 * Returns the first instant strictly after `after` that satisfies `target`,
 * aligned to the start of a minute in `target.timezone`.
 *
 * @throws {RangeError} when no matching instant exists within the search horizon
 *   (an unsatisfiable expression such as `0 0 30 2 *`).
 */
export function nextRun(target: CronExpression | ValidatedCronSchedule, after: Date): Date {
  const expr = unwrapExpression(target);
  const timezone = expr.timezone || 'UTC';
  if (timezone === 'UTC' || timezone === 'Etc/UTC') {
    return nextRunUTC(expr, after);
  }
  return nextRunInTimezone(expr, after, timezone);
}

/**
 * Returns up to `limit` successive run times after `after`, oldest first.
 * Stops early if the expression becomes unsatisfiable.
 */
export function nextRuns(
  target: CronExpression | ValidatedCronSchedule,
  after: Date,
  limit: number,
): Date[] {
  const out: Date[] = [];
  let cursor = after;
  for (let i = 0; i < limit; i++) {
    try {
      cursor = nextRun(target, cursor);
    } catch {
      break;
    }
    out.push(cursor);
  }
  return out;
}
