import { describe, expect, it } from 'vitest';
import {
  CronParseError,
  parseStrictSchedule,
  validateTimezone,
} from './parser';
import { nextRun, nextRuns } from './next-run';
import { humanizeStrictSchedule } from './humanize';
import { getDigestSchedule, getNextDigestRun, shouldRunDigestJob } from './digest-job';

describe('strict cron parser — explicit timezone & ambiguity rejection (#2532)', () => {
  it('requires an explicit canonical IANA timezone and rejects ambiguous abbreviations', () => {
    expect(validateTimezone('UTC')).toBe('UTC');
    expect(validateTimezone('America/New_York')).toBe('America/New_York');
    expect(validateTimezone('Asia/Tokyo')).toBe('Asia/Tokyo');

    for (const badTz of ['', '   ', 'EST', 'PST', 'CST', 'IST', 'LOCAL', 'Mars/Olympus', 'UTC+5']) {
      expect(() => validateTimezone(badTz)).toThrow(CronParseError);
      expect(() => parseStrictSchedule('0 9 * * *', badTz)).toThrow(CronParseError);
    }
  });

  it('rejects ambiguous cron expressions in strict mode', () => {
    const ambiguousCases: Array<[string, RegExp]> = [
      // Both day-of-month and day-of-week restricted (classic OR-vs-AND ambiguity)
      ['0 9 1 * 1', /day-of-month and day-of-week/i],
      // Non-standard macros and extensions
      ['@daily', /macro/i],
      ['@reboot', /macro/i],
      ['0 9 ? * 1', /non-standard\/ambiguous/i],
      ['0 9 L * *', /non-standard\/ambiguous/i],
      ['0 9 15W * *', /non-standard\/ambiguous/i],
      ['0 9 * * 5#3', /non-standard\/ambiguous/i],
      // Sunday alias 7 ambiguity in strict mode
      ['0 9 * * 7', /out of range \(0-6\)/i],
      // Redundant /1 step and collapsed single-value range
      ['*/1 * * * *', /redundant/i],
      ['5-5 * * * *', /single value/i],
      // Open-ended start/step ambiguity
      ['50/5 * * * *', /open-ended step/i],
      // Step exceeding span (silently collapses to single value)
      ['0/999 * * * *', /open-ended step|exceeds the range/i],
      ['*/60 * * * *', /exceeds the range/i],
      // Duplicate values
      ['5,5 * * * *', /duplicate\/overlapping/i],
      ['1-5,3 * * * *', /duplicate\/overlapping/i],
      // Unsatisfiable calendar dates
      ['0 0 30 2 *', /impossible calendar date/i],
      ['0 0 31 4 *', /impossible calendar date/i],
      ['0 0 31 6,9,11 *', /impossible calendar date/i],
    ];

    for (const [expr, pattern] of ambiguousCases) {
      expect(() => parseStrictSchedule(expr, 'UTC')).toThrow(CronParseError);
      expect(() => parseStrictSchedule(expr, 'UTC')).toThrow(pattern);
    }
  });

  it('produces immutable ValidatedCronSchedule objects with canonical representation', () => {
    const schedule = parseStrictSchedule('  30 9 * * 1-5  ', 'America/New_York');
    expect(schedule.source).toBe('30 9 * * 1-5');
    expect(schedule.timezone).toBe('America/New_York');
    expect(schedule.canonical).toBe('30 9 * * 1-5 [America/New_York]');
    expect(Object.isFrozen(schedule)).toBe(true);
    expect(Object.isFrozen(schedule.expression)).toBe(true);
    expect(humanizeStrictSchedule('30 9 * * *', 'America/New_York')).toBe(
      'every day at 09:30 America/New_York',
    );
    expect(humanizeStrictSchedule('0 9 1 * 1', 'UTC')).toMatch(/^Invalid: /);
    expect(humanizeStrictSchedule('0 9 * * *', 'EST')).toMatch(/^Invalid: /);
  });

  it('computes predictable timezone-aware nextRun times including DST transitions', () => {
    // America/New_York in winter (EST = UTC-5): 09:00 local = 14:00 UTC
    const nyDaily = parseStrictSchedule('0 9 * * *', 'America/New_York');
    expect(nextRun(nyDaily, new Date('2026-01-15T13:00:00.000Z')).toISOString()).toBe(
      '2026-01-15T14:00:00.000Z',
    );

    // America/New_York spring-forward DST on 2026-03-08 (02:00 jumps to 03:00; EDT = UTC-4):
    // A schedule for 02:30 America/New_York does NOT exist on 2026-03-08, so it skips cleanly to 2026-03-09T02:30 EDT (06:30 UTC)
    const nyDstSkip = parseStrictSchedule('30 2 * * *', 'America/New_York');
    expect(nextRun(nyDstSkip, new Date('2026-03-08T06:00:00.000Z')).toISOString()).toBe(
      '2026-03-09T06:30:00.000Z',
    );

    // America/New_York fall-back DST on 2026-11-01 (01:30 occurs twice: 05:30Z EDT and 06:30Z EST):
    // Running after the first 01:30 (05:30Z) must NOT re-fire at 06:30Z on the same local wall time;
    // it advances cleanly to the next day 2026-11-02T01:30 EST (06:30Z).
    const nyFallBack = parseStrictSchedule('30 1 * * *', 'America/New_York');
    const runs = nextRuns(nyFallBack, new Date('2026-11-01T05:00:00.000Z'), 2);
    expect(runs.map((d) => d.toISOString())).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-02T06:30:00.000Z',
    ]);
  });

  it('uses validated schedules and explicit timezones in digest-job helpers', () => {
    const daily = getDigestSchedule('daily', 'UTC');
    expect(daily?.canonical).toBe('0 0 * * * [UTC]');

    // Exact minute match (00:00 UTC runs; 00:30 UTC does not)
    expect(
      shouldRunDigestJob({
        userId: 'u1',
        frequency: 'daily',
        now: new Date('2026-05-04T00:00:00.000Z'),
        timezone: 'UTC',
      }),
    ).toBe(true);
    expect(
      shouldRunDigestJob({
        userId: 'u1',
        frequency: 'daily',
        now: new Date('2026-05-04T00:30:00.000Z'),
        timezone: 'UTC',
      }),
    ).toBe(false);

    // Non-UTC timezone: 00:00 Asia/Tokyo == 15:00 UTC previous day
    expect(
      shouldRunDigestJob({
        userId: 'u1',
        frequency: 'daily',
        now: new Date('2026-05-03T15:00:00.000Z'),
        timezone: 'Asia/Tokyo',
      }),
    ).toBe(true);

    // Weekly digest next run in UTC (2026-05-04 is Monday)
    expect(
      getNextDigestRun('weekly', new Date('2026-05-03T12:00:00.000Z'), 'UTC')?.toISOString(),
    ).toBe('2026-05-04T00:00:00.000Z');

    // Ambiguous timezone fails closed
    expect(() =>
      shouldRunDigestJob({
        userId: 'u1',
        frequency: 'daily',
        now: new Date('2026-05-04T00:00:00.000Z'),
        timezone: 'EST',
      }),
    ).toThrow(CronParseError);
  });
});
