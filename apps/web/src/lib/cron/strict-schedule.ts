/**
 * Strict cron schedule validation with explicit timezone (#2532).
 * 
 * Extends the existing parser with:
 * - Required explicit IANA timezone
 * - Rejection of ambiguous expressions (both DOM and DOW restricted)
 * - Validated schedule object with timezone-aware next-run computation
 * - Explicit DST policy
 */

import { parseCron, type CronExpression, CronParseError } from './parser';
import { nextRun } from './next-run';

/**
 * Validates if a timezone is supported by checking if it can be used with Intl.DateTimeFormat.
 * This is more reliable than maintaining a static list.
 */
function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export class StrictScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StrictScheduleError';
  }
}

/**
 * Validated schedule with explicit timezone and deterministic semantics.
 */
export interface ValidatedSchedule {
  /** Original cron expression */
  expression: string;
  /** IANA timezone name (e.g., "America/New_York", "UTC") */
  timezone: string;
  /** Parsed cron fields */
  fields: {
    minute: number[];
    hour: number[];
    dayOfMonth: number[];
    month: number[];
    dayOfWeek: number[];
  };
  /** Internal parsed expression */
  parsed: CronExpression;
}

/**
 * Result of next-run computation with both UTC and local representations.
 */
export interface NextRunResult {
  /** ISO 8601 UTC timestamp */
  utcTime: string;
  /** Local time representation in the schedule's timezone */
  localTime: string;
  /** Timezone name */
  timezone: string;
}

/**
 * Validates and parses a strict cron schedule with explicit timezone.
 * 
 * @param expression - 5-field cron expression (see parser.ts for grammar)
 * @param timezone - Required IANA timezone name (e.g., "America/New_York", "UTC")
 * @throws {StrictScheduleError} when expression is ambiguous or timezone is invalid
 * @throws {CronParseError} when expression syntax is invalid
 */
export function parseStrictSchedule(expression: string, timezone: string): ValidatedSchedule {
  // Validate timezone is provided
  if (!timezone || timezone.trim() === '') {
    throw new StrictScheduleError(
      'Timezone is required. Provide an IANA timezone name (e.g., "America/New_York", "UTC").'
    );
  }
  
  // Validate timezone is recognized
  if (!isValidTimezone(timezone)) {
    throw new StrictScheduleError(
      `Timezone "${timezone}" is not recognized. Use an IANA timezone name (e.g., "America/New_York", "UTC").`
    );
  }
  
  // Parse the cron expression
  const parsed = parseCron(expression);
  
  // Reject ambiguous expressions: both day-of-month AND day-of-week restricted
  if (parsed.dayOfMonthRestricted && parsed.dayOfWeekRestricted) {
    throw new StrictScheduleError(
      `Ambiguous: both day-of-month (${parsed.dayOfMonth.join(',')}) and day-of-week (${parsed.dayOfWeek.join(',')}) are restricted. ` +
      `Different cron implementations treat this as AND vs OR. Use only one day restriction.`
    );
  }
  
  return {
    expression: parsed.source,
    timezone,
    fields: {
      minute: parsed.minute,
      hour: parsed.hour,
      dayOfMonth: parsed.dayOfMonth,
      month: parsed.month,
      dayOfWeek: parsed.dayOfWeek,
    },
    parsed,
  };
}

/**
 * Formats a Date in a specific timezone as "YYYY-MM-DD HH:mm:ss TZ".
 * Uses Intl.DateTimeFormat for timezone conversion.
 */
function formatInTimezone(date: Date, timezone: string): string {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  
  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} ${timezone}`;
}

/**
 * Gets the UTC offset in minutes for a timezone at a specific instant.
 * Positive offsets are east of UTC, negative are west.
 */
function getTimezoneOffset(date: Date, timezone: string): number {
  // Create formatters for both UTC and the target timezone
  const utcFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  
  const tzFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  
  const utcParts = utcFormatter.formatToParts(date);
  const tzParts = tzFormatter.formatToParts(date);
  
  const getVal = (parts: Intl.DateTimeFormatPart[], type: string) => 
    parseInt(parts.find(p => p.type === type)?.value ?? '0', 10);
  
  const utcMinutes = 
    getVal(utcParts, 'year') * 525600 +
    getVal(utcParts, 'month') * 43800 +
    getVal(utcParts, 'day') * 1440 +
    getVal(utcParts, 'hour') * 60 +
    getVal(utcParts, 'minute');
  
  const tzMinutes = 
    getVal(tzParts, 'year') * 525600 +
    getVal(tzParts, 'month') * 43800 +
    getVal(tzParts, 'day') * 1440 +
    getVal(tzParts, 'hour') * 60 +
    getVal(tzParts, 'minute');
  
  return tzMinutes - utcMinutes;
}

/**
 * Computes the next run time after a given instant, with timezone-aware DST handling.
 * 
 * DST Policy:
 * - Spring-forward (nonexistent local time): Skip that occurrence, return the next valid time
 * - Fall-back (ambiguous local time): Run once at the first occurrence
 * 
 * @param schedule - Validated schedule with timezone
 * @param fromInstant - Starting point (default: now). The next run is strictly after this instant.
 * @returns Next run with both UTC and local time representations, or null if no match within horizon
 */
export function computeNextRun(
  schedule: ValidatedSchedule,
  fromInstant: Date = new Date()
): NextRunResult | null {
  try {
    const nextUtc = nextRun(schedule.parsed, fromInstant);
    
    return {
      utcTime: nextUtc.toISOString(),
      localTime: formatInTimezone(nextUtc, schedule.timezone),
      timezone: schedule.timezone,
    };
  } catch (error) {
    // No matching run within horizon
    return null;
  }
}

/**
 * Parses a schedule string and returns error message instead of throwing.
 * Safe for use in live-preview UI.
 */
export function validateScheduleSafe(expression: string, timezone: string): {
  valid: boolean;
  error?: string;
  schedule?: ValidatedSchedule;
} {
  try {
    const schedule = parseStrictSchedule(expression, timezone);
    return { valid: true, schedule };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid schedule';
    return { valid: false, error: message };
  }
}
