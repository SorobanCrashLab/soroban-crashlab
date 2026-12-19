import { afterEach, describe, expect, it } from 'vitest';
import { CronParseError, parseCron } from './parser';
import { nextRun, nextRuns } from './next-run';
import { evaluateTick } from './tick-evaluator';
import type { Schedule } from './schedule-store';

const ORIGINAL_TZ = process.env.TZ;
afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

const next = (cron: string, from: string) => nextRun(parseCron(cron), new Date(from)).toISOString();

// 2026 US DST: spring forward 03-08 (local 02:00 does not exist),
// fall back 11-01 (local 01:00-02:00 occurs twice). EU: 03-29 / 10-25.
describe('DST: schedules are UTC-anchored and host-timezone independent', () => {
  const zones = ['UTC', 'America/New_York', 'Europe/London', 'Australia/Lord_Howe', 'Pacific/Apia'];
  const table: Array<[string, string, string, string]> = [
    // [label, cron, after (UTC), expected next (UTC)]
    ['US spring-forward day, 02:30', '30 2 * * *', '2026-03-08T00:00:00.000Z', '2026-03-08T02:30:00.000Z'],
    ['US spring-forward, hourly crossing 02:00 local', '0 * * * *', '2026-03-08T06:30:00.000Z', '2026-03-08T07:00:00.000Z'],
    ['US fall-back day, 01:30 occurs once in UTC', '30 1 * * *', '2026-11-01T00:00:00.000Z', '2026-11-01T01:30:00.000Z'],
    ['US fall-back, next hit after 01:30 is next day', '30 1 * * *', '2026-11-01T01:30:00.000Z', '2026-11-02T01:30:00.000Z'],
    ['EU spring-forward 01:00 UTC gap', '30 1 29 3 *', '2026-03-01T00:00:00.000Z', '2026-03-29T01:30:00.000Z'],
    ['EU fall-back 25 Oct', '30 0 25 10 *', '2026-10-01T00:00:00.000Z', '2026-10-25T00:30:00.000Z'],
  ];

  for (const zone of zones) {
    for (const [label, cron, after, expected] of table) {
      it(`${label} [TZ=${zone}]`, () => {
        process.env.TZ = zone;
        expect(next(cron, after)).toBe(expected);
      });
    }
  }

  it('hourly cadence across both US transitions is exactly 1h apart in every zone', () => {
    for (const zone of zones) {
      process.env.TZ = zone;
      for (const start of ['2026-03-08T04:00:00.000Z', '2026-11-01T03:00:00.000Z']) {
        const runs = nextRuns(parseCron('0 * * * *'), new Date(start), 8);
        expect(runs).toHaveLength(8);
        for (let i = 1; i < runs.length; i++) {
          expect(runs[i].getTime() - runs[i - 1].getTime()).toBe(3_600_000);
        }
      }
    }
  });

  it('a daily job fires exactly once per UTC day across the fall-back transition', () => {
    process.env.TZ = 'America/New_York';
    const runs = nextRuns(parseCron('30 1 * * *'), new Date('2026-10-30T00:00:00.000Z'), 5);
    expect(runs.map((r) => r.toISOString())).toEqual([
      '2026-10-30T01:30:00.000Z', '2026-10-31T01:30:00.000Z', '2026-11-01T01:30:00.000Z',
      '2026-11-02T01:30:00.000Z', '2026-11-03T01:30:00.000Z',
    ]);
  });
});

describe('timezone / calendar boundaries with fixed clocks', () => {
  const table: Array<[string, string, string, string]> = [
    ['year rollover', '0 0 1 1 *', '2026-12-31T23:59:59.999Z', '2027-01-01T00:00:00.000Z'],
    ['leap day 2028', '0 0 29 2 *', '2027-03-01T00:00:00.000Z', '2028-02-29T00:00:00.000Z'],
    ['non-leap century 2100 skips Feb 29', '0 0 29 2 *', '2096-03-01T00:00:00.000Z', '2104-02-29T00:00:00.000Z'],
    ['end of month 31st skips 30-day months', '0 0 31 * *', '2026-09-01T00:00:00.000Z', '2026-10-31T00:00:00.000Z'],
    ['sub-minute input rounds up to next minute', '* * * * *', '2026-06-01T10:00:59.999Z', '2026-06-01T10:01:00.000Z'],
    ['input exactly on a match is excluded', '0 0 * * *', '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z'],
    ['Sunday as 0 and 7 agree', '0 0 * * 7', '2026-03-02T00:00:00.000Z', '2026-03-08T00:00:00.000Z'],
    ['Sunday as 0', '0 0 * * 0', '2026-03-02T00:00:00.000Z', '2026-03-08T00:00:00.000Z'],
  ];
  for (const [label, cron, after, expected] of table) {
    it(label, () => expect(next(cron, after)).toBe(expected));
  }

  it('next run is predictable: same input always yields the same output', () => {
    const expr = parseCron('*/7 3,15 * * 1-5');
    const from = new Date('2026-05-05T12:00:00.000Z');
    const a = nextRuns(expr, from, 10).map((d) => d.toISOString());
    const b = nextRuns(expr, from, 10).map((d) => d.toISOString());
    expect(a).toEqual(b);
    expect(a).toEqual([...a].sort());
  });

  it('day-of-month + day-of-week both restricted is an OR (documented, deterministic)', () => {
    // 2026-03-02 is a Monday; the 15th is a Sunday. Either matches.
    expect(next('0 0 15 * 1', '2026-03-01T00:00:00.000Z')).toBe('2026-03-02T00:00:00.000Z');
    expect(next('0 0 15 * 1', '2026-03-02T00:00:00.000Z')).toBe('2026-03-09T00:00:00.000Z');
    expect(next('0 0 15 * 1', '2026-03-14T00:00:00.000Z')).toBe('2026-03-15T00:00:00.000Z');
  });

  it('unsatisfiable expressions throw instead of hanging', () => {
    expect(() => nextRun(parseCron('0 0 30 2 *'), new Date('2026-01-01T00:00:00Z'))).toThrow(RangeError);
    expect(nextRuns(parseCron('0 0 31 4 *'), new Date('2026-01-01T00:00:00Z'), 3)).toEqual([]);
  });
});

describe('ambiguous / malformed expressions are rejected', () => {
  const bad: Array<[string, string]> = [
    ['', 'empty'],
    ['   ', 'blank'],
    ['* * * *', 'too few fields'],
    ['* * * * * *', 'six fields (seconds ambiguity)'],
    ['@daily', 'macro alias'],
    ['0 0 * * MON', 'named weekday'],
    ['0 0 1 JAN *', 'named month'],
    ['0 0 ? * *', 'question mark'],
    ['0 0 L * *', 'last-day token'],
    ['*/0 * * * *', 'zero step'],
    ['*/5/2 * * * *', 'double step'],
    ['1-5-9 * * * *', 'double range'],
    ['5-1 * * * *', 'inverted range'],
    ['60 * * * *', 'minute out of range'],
    ['0 24 * * *', 'hour out of range'],
    ['0 0 0 * *', 'day-of-month zero'],
    ['0 0 32 * *', 'day-of-month 32'],
    ['0 0 * 13 *', 'month 13'],
    ['0 0 * * 8', 'weekday 8'],
    ['1,,2 * * * *', 'empty list item'],
    ['-5 * * * *', 'negative'],
    ['1.5 * * * *', 'decimal'],
    ['/5 * * * *', 'missing base before slash'],
  ];
  for (const [src, label] of bad) {
    it(`rejects ${label}: "${src}"`, () => {
      expect(() => parseCron(src)).toThrow(CronParseError);
    });
  }
});

describe('overlapping ticks with a fixed clock never double-fire', () => {
  const sched: Schedule = {
    id: 's1', name: 'Hourly', cron: '0 * * * *', enabled: true,
    createdAt: '2026-03-08T04:00:00.000Z', updatedAt: '2026-03-08T04:00:00.000Z', lastRunAt: null,
  };

  it('replaying the same tick across the US spring-forward instant is idempotent', () => {
    process.env.TZ = 'America/New_York';
    const now = new Date('2026-03-08T07:00:30.000Z'); // 03:00 EDT, 02:00 local never existed
    const first = evaluateTick({ schedules: [sched], history: [], now });
    expect(first.created).toHaveLength(1);
    expect(first.created[0].scheduledFor).toBe('2026-03-08T07:00:00.000Z');
    expect(first.created[0].tickCount).toBe(3); // 05:00, 06:00, 07:00 UTC collapsed
    const second = evaluateTick({ schedules: first.schedules, history: first.history, now });
    expect(second.created).toEqual([]);
    expect(second.history).toHaveLength(1);
  });

  it('fall-back repeated local hour yields two distinct UTC ticks', () => {
    process.env.TZ = 'America/New_York';
    const s = { ...sched, createdAt: '2026-11-01T04:30:00.000Z' };
    const out = evaluateTick({ schedules: [s], history: [], now: new Date('2026-11-01T07:00:00.000Z') });
    expect(out.created).toHaveLength(1);
    expect(out.created[0].tickCount).toBe(3); // 05:00, 06:00, 07:00 UTC
  });
});
