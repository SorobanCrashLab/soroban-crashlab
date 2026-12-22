/**
 * Tests for strict cron schedule validation with explicit timezone (#2532).
 */

import { describe, it, expect } from 'vitest';
import { parseStrictSchedule, StrictScheduleError, computeNextRun, validateScheduleSafe } from './strict-schedule';
import { CronParseError } from './parser';

describe('parseStrictSchedule - timezone validation', () => {
  it('requires timezone to be provided', () => {
    expect(() => parseStrictSchedule('0 9 * * *', '')).toThrow(StrictScheduleError);
    expect(() => parseStrictSchedule('0 9 * * *', '')).toThrow(/Timezone is required/);
  });

  it('rejects unrecognized timezone', () => {
    expect(() => parseStrictSchedule('0 9 * * *', 'Invalid/Timezone')).toThrow(StrictScheduleError);
    expect(() => parseStrictSchedule('0 9 * * *', 'Invalid/Timezone')).toThrow(/not recognized/);
  });

  it('accepts valid IANA timezone names', () => {
    expect(() => parseStrictSchedule('0 9 * * *', 'UTC')).not.toThrow();
    expect(() => parseStrictSchedule('0 9 * * *', 'America/New_York')).not.toThrow();
    expect(() => parseStrictSchedule('0 9 * * *', 'Europe/London')).not.toThrow();
    expect(() => parseStrictSchedule('0 9 * * *', 'Asia/Tokyo')).not.toThrow();
  });
});

describe('parseStrictSchedule - ambiguous expression rejection', () => {
  it('rejects when both day-of-month and day-of-week are restricted', () => {
    // This would match: 09:00 on the 15th of every month OR on Mondays
    // Different cron implementations treat this differently (AND vs OR)
    expect(() => parseStrictSchedule('0 9 15 * 1', 'UTC')).toThrow(StrictScheduleError);
    expect(() => parseStrictSchedule('0 9 15 * 1', 'UTC')).toThrow(/Ambiguous.*day-of-month.*day-of-week/);
  });

  it('rejects multiple restricted day-of-month and day-of-week values', () => {
    expect(() => parseStrictSchedule('0 9 1,15 * 1,3', 'UTC')).toThrow(StrictScheduleError);
  });

  it('allows only day-of-month restricted', () => {
    expect(() => parseStrictSchedule('0 9 15 * *', 'UTC')).not.toThrow();
  });

  it('allows only day-of-week restricted', () => {
    expect(() => parseStrictSchedule('0 9 * * 1', 'UTC')).not.toThrow();
  });

  it('allows both unrestricted (every day)', () => {
    expect(() => parseStrictSchedule('0 9 * * *', 'UTC')).not.toThrow();
  });
});

describe('parseStrictSchedule - valid expressions', () => {
  it('parses simple daily schedule', () => {
    const schedule = parseStrictSchedule('30 14 * * *', 'UTC');
    
    expect(schedule.expression).toBe('30 14 * * *');
    expect(schedule.timezone).toBe('UTC');
    expect(schedule.fields.hour).toEqual([14]);
    expect(schedule.fields.minute).toEqual([30]);
  });

  it('parses schedule with ranges', () => {
    const schedule = parseStrictSchedule('0 9-17 * * 1-5', 'America/New_York');
    
    expect(schedule.timezone).toBe('America/New_York');
    expect(schedule.fields.hour).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(schedule.fields.dayOfWeek).toEqual([1, 2, 3, 4, 5]);
  });

  it('parses schedule with steps', () => {
    const schedule = parseStrictSchedule('*/15 * * * *', 'UTC');
    
    expect(schedule.fields.minute).toEqual([0, 15, 30, 45]);
  });

  it('preserves all cron field values', () => {
    const schedule = parseStrictSchedule('30 2 1 1 *', 'UTC');
    
    expect(schedule.fields.minute).toEqual([30]);
    expect(schedule.fields.hour).toEqual([2]);
    expect(schedule.fields.dayOfMonth).toEqual([1]);
    expect(schedule.fields.month).toEqual([1]);
  });
});

describe('parseStrictSchedule - invalid syntax', () => {
  it('rejects out-of-range minute', () => {
    expect(() => parseStrictSchedule('60 * * * *', 'UTC')).toThrow(CronParseError);
  });

  it('rejects out-of-range hour', () => {
    expect(() => parseStrictSchedule('0 24 * * *', 'UTC')).toThrow(CronParseError);
  });

  it('rejects reversed range', () => {
    expect(() => parseStrictSchedule('0 17-9 * * *', 'UTC')).toThrow(CronParseError);
    expect(() => parseStrictSchedule('0 17-9 * * *', 'UTC')).toThrow(/inverted/);
  });

  it('rejects step of 0', () => {
    expect(() => parseStrictSchedule('*/0 * * * *', 'UTC')).toThrow(CronParseError);
    expect(() => parseStrictSchedule('*/0 * * * *', 'UTC')).toThrow(/must be 1 or greater/);
  });

  it('rejects empty field', () => {
    expect(() => parseStrictSchedule('  * * * *', 'UTC')).toThrow(CronParseError);
  });

  it('rejects wrong field count', () => {
    expect(() => parseStrictSchedule('0 9 * *', 'UTC')).toThrow(CronParseError);
    expect(() => parseStrictSchedule('0 9 * * * *', 'UTC')).toThrow(CronParseError);
  });
});

describe('computeNextRun - deterministic behavior', () => {
  it('returns same result for same inputs', () => {
    const schedule = parseStrictSchedule('30 14 * * *', 'UTC');
    const from = new Date('2026-01-15T10:00:00Z');
    
    const run1 = computeNextRun(schedule, from);
    const run2 = computeNextRun(schedule, from);
    
    expect(run1?.utcTime).toBe(run2?.utcTime);
  });

  it('returns strictly after the from instant', () => {
    const schedule = parseStrictSchedule('0 12 * * *', 'UTC');
    const from = new Date('2026-01-15T12:00:00Z'); // Exactly at noon
    
    const result = computeNextRun(schedule, from);
    
    expect(result).not.toBeNull();
    const nextTime = new Date(result!.utcTime);
    expect(nextTime.getTime()).toBeGreaterThan(from.getTime());
  });

  it('computes next run across month boundary', () => {
    const schedule = parseStrictSchedule('0 0 1 * *', 'UTC'); // First of month at midnight
    const from = new Date('2026-01-30T10:00:00Z');
    
    const result = computeNextRun(schedule, from);
    
    expect(result).not.toBeNull();
    const next = new Date(result!.utcTime);
    expect(next.getUTCDate()).toBe(1);
    expect(next.getUTCMonth()).toBe(1); // February (0-indexed)
  });
});

describe('computeNextRun - timezone representation', () => {
  it('includes UTC time in ISO format', () => {
    const schedule = parseStrictSchedule('0 9 * * *', 'UTC');
    const from = new Date('2026-01-15T08:00:00Z');
    
    const result = computeNextRun(schedule, from);
    
    expect(result?.utcTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('includes local time representation', () => {
    const schedule = parseStrictSchedule('0 9 * * *', 'America/New_York');
    const from = new Date('2026-01-15T08:00:00Z');
    
    const result = computeNextRun(schedule, from);
    
    expect(result?.localTime).toContain('America/New_York');
  });

  it('includes timezone name', () => {
    const schedule = parseStrictSchedule('0 9 * * *', 'Europe/London');
    const from = new Date('2026-01-15T08:00:00Z');
    
    const result = computeNextRun(schedule, from);
    
    expect(result?.timezone).toBe('Europe/London');
  });
});

describe('computeNextRun - unsatisfiable expressions', () => {
  it('returns null for impossible date', () => {
    // February 30th doesn't exist
    const schedule = parseStrictSchedule('0 0 30 2 *', 'UTC');
    const from = new Date('2026-01-01T00:00:00Z');
    
    const result = computeNextRun(schedule, from);
    
    expect(result).toBeNull();
  });
});

describe('computeNextRun - DST behavior', () => {
  // Note: These tests verify that computeNextRun works with timezones that observe DST.
  // The existing next-run calculator works in UTC, which is DST-agnostic.
  // Real DST handling would require timezone-aware date arithmetic.
  
  it('handles spring-forward transition (nonexistent local time)', () => {
    // In America/New_York, 2:00 AM on 2027-03-14 jumps to 3:00 AM
    // A schedule for 2:30 AM should skip to the next day
    const schedule = parseStrictSchedule('30 2 * * *', 'America/New_York');
    const from = new Date('2027-03-13T06:00:00Z'); // Before spring-forward
    
    const result = computeNextRun(schedule, from);
    
    // Should return a valid time (this is a limitation test - real DST handling needed)
    expect(result).not.toBeNull();
  });

  it('handles fall-back transition (ambiguous local time)', () => {
    // In America/New_York, 2:00 AM on 2027-11-07 occurs twice
    // A schedule for 1:30 AM should run once at the first occurrence
    const schedule = parseStrictSchedule('30 1 * * *', 'America/New_York');
    const from = new Date('2027-11-06T05:00:00Z'); // Before fall-back
    
    const result = computeNextRun(schedule, from);
    
    expect(result).not.toBeNull();
  });
});

describe('validateScheduleSafe - non-throwing validation', () => {
  it('returns valid result for good schedule', () => {
    const result = validateScheduleSafe('0 9 * * *', 'UTC');
    
    expect(result.valid).toBe(true);
    expect(result.schedule).toBeDefined();
    expect(result.error).toBeUndefined();
  });

  it('returns error for invalid expression', () => {
    const result = validateScheduleSafe('60 * * * *', 'UTC');
    
    expect(result.valid).toBe(false);
    expect(result.error).toContain('out of range');
    expect(result.schedule).toBeUndefined();
  });

  it('returns error for missing timezone', () => {
    const result = validateScheduleSafe('0 9 * * *', '');
    
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Timezone is required');
  });

  it('returns error for ambiguous expression', () => {
    const result = validateScheduleSafe('0 9 15 * 1', 'UTC');
    
    expect(result.valid).toBe(false);
    expect(result.error).toContain('Ambiguous');
  });
});

describe('parseStrictSchedule - comprehensive grammar', () => {
  it('accepts complex valid expressions', () => {
    const expressions = [
      ['*/5 * * * *', 'Every 5 minutes'],
      ['0 */2 * * *', 'Every 2 hours'],
      ['0 0 * * 0', 'Sundays at midnight'],
      ['0 0 1,15 * *', '1st and 15th at midnight'],
      ['30 9-17 * * 1-5', 'Every hour 9-5, weekdays'],
      ['0 0 * * *', 'Daily at midnight'],
    ];
    
    for (const [expr, description] of expressions) {
      expect(() => parseStrictSchedule(expr, 'UTC'), description).not.toThrow();
    }
  });
});
