/*
 * Calibration tests for profile normalization and overhead measurement
 * (HRD-086 / #2546).
 */

import { describe, expect, it } from 'vitest';
import {
  PROFILE_METRIC_SCHEMA_VERSION,
  measureInstrumentationOverhead,
  normalizeMetrics,
  parseProfilePayload,
} from './normalize';

describe('normalizeMetrics', () => {
  it('keeps well-formed metrics and drops malformed rows', () => {
    const metrics = normalizeMetrics({
      metrics: [
        { spanId: ' span-1 ', name: 'execute', value: 12.5, unit: 'ms' },
        { spanId: '', name: 'bad', value: 1, unit: 'ms' },
        { spanId: 'span-2', name: 'bad', value: Number.NaN, unit: 'ms' },
        { spanId: 'span-3', name: 'bad', value: 3, unit: 7 },
        null,
        'nope',
      ],
    });

    expect(metrics).toEqual([
      { spanId: 'span-1', name: 'execute', value: 12.5, unit: 'ms' },
    ]);
  });

  it('returns an empty list for non-object input', () => {
    expect(normalizeMetrics(null)).toEqual([]);
    expect(normalizeMetrics('trace')).toEqual([]);
    expect(normalizeMetrics({})).toEqual([]);
  });
});

describe('parseProfilePayload', () => {
  it('upgrades a v1 payload to the current schema version', () => {
    const parsed = parseProfilePayload({
      schemaVersion: 1,
      metrics: [{ spanId: 's1', name: 'op', value: 4, unit: 'ms' }],
    });
    expect(parsed.schemaVersion).toBe(PROFILE_METRIC_SCHEMA_VERSION);
    expect(parsed.metrics).toHaveLength(1);
    expect(parsed.sampling).toBeUndefined();
  });

  it('preserves valid sampling metadata from a v2 payload', () => {
    const parsed = parseProfilePayload({
      schemaVersion: 2,
      metrics: [],
      sampling: {
        sampleRate: 0.25,
        sampledSpans: 25,
        alwaysSampledSpans: 5,
        totalSpans: 105,
        overheadMsPerSample: 0.1,
        overheadRatio: 0.01,
        overheadBudgetRatio: 0.02,
        budgetExceeded: false,
        maxSamples: 1000,
      },
    });
    expect(parsed.sampling?.sampleRate).toBe(0.25);
    expect(parsed.sampling?.budgetExceeded).toBe(false);
  });

  it('drops malformed sampling metadata instead of trusting it', () => {
    const parsed = parseProfilePayload({
      schemaVersion: 2,
      metrics: [],
      sampling: { sampleRate: 'fast' },
    });
    expect(parsed.sampling).toBeUndefined();
  });

  it('rejects payloads from a newer schema version', () => {
    expect(() =>
      parseProfilePayload({ schemaVersion: PROFILE_METRIC_SCHEMA_VERSION + 1, metrics: [] }),
    ).toThrow(/newer than supported/);
  });
});

describe('measureInstrumentationOverhead calibration', () => {
  it('reports the per-sample cost using the supplied clock', () => {
    let tick = 0;
    const clock = () => {
      tick += 1;
      return tick * 10; // 10ms per clock read: start=10, end=20
    };
    const measurement = measureInstrumentationOverhead(5, () => {}, clock);

    expect(measurement.iterations).toBe(5);
    expect(measurement.totalMs).toBe(10);
    expect(measurement.perSampleMs).toBe(2);
  });

  it('runs one warm-up call that is not billed to the measurement', () => {
    let calls = 0;
    const clock = () => (calls > 0 ? 4 : 0);
    const measurement = measureInstrumentationOverhead(3, () => {
      calls += 1;
    }, clock);

    // 1 warm-up + 3 measured iterations
    expect(calls).toBe(4);
    expect(measurement.iterations).toBe(3);
  });

  it('normalises invalid iteration counts and never returns a negative cost', () => {
    let first = true;
    const clock = () => {
      if (first) {
        first = false;
        return 10;
      }
      return 5; // backwards clock must clamp to zero, not go negative
    };
    const measurement = measureInstrumentationOverhead(0, () => {}, clock);
    expect(measurement.iterations).toBe(1);
    expect(measurement.perSampleMs).toBe(0);
  });

  it('measures real recorder cost as a finite, non-negative number', () => {
    const measurement = measureInstrumentationOverhead(200, () => {
      const buffer = new Array<number>(8).fill(1);
      buffer.reduce((sum, value) => sum + value, 0);
    });
    expect(measurement.iterations).toBe(200);
    expect(Number.isFinite(measurement.perSampleMs)).toBe(true);
    expect(measurement.perSampleMs).toBeGreaterThanOrEqual(0);
    expect(measurement.perSampleMs).toBeLessThan(50);
  });
});
