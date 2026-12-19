/*
 * Tests for profile comparison, regression flags and noise floors
 * (HRD-086 / #2546).
 */

import { describe, expect, it } from 'vitest';
import {
  compareAggregatedProfiles,
  compareProfiles,
  noiseFloorFromSampling,
} from './compare';
import type { AggregatedSpan } from './aggregate';

function span(id: string, durationMs: number): AggregatedSpan {
  return {
    id,
    name: id,
    durationMs,
    units: {
      durationMs: 'ms',
      cpuMs: 'ms',
      memoryBytes: 'bytes',
      ledgerReads: 'count',
      ledgerWrites: 'count',
    },
    cpuMs: 0,
    memoryBytes: 0,
    ledgerReads: 0,
    ledgerWrites: 0,
    samples: 1,
  };
}

describe('compareProfiles', () => {
  it('flags relative regressions above the threshold', () => {
    const deltas = compareProfiles([100, 200], [120, 150]);
    expect(deltas[0]).toMatchObject({ before: 100, after: 120, delta: 20, regression: true });
    expect(deltas[1]).toMatchObject({ before: 200, after: 150, delta: -50, regression: false });
  });

  it('respects a custom regression threshold', () => {
    const strict = compareProfiles([100], [105], { regressionThreshold: 0.01 });
    expect(strict[0].regression).toBe(true);

    const relaxed = compareProfiles([100], [105], { regressionThreshold: 0.2 });
    expect(relaxed[0].regression).toBe(false);
  });

  it('treats deltas inside the noise floor as noise, not regressions', () => {
    const withNoise = compareProfiles([100], [103], {
      regressionThreshold: 0.01,
      noiseFloor: 5,
    });
    expect(withNoise[0].withinNoise).toBe(true);
    expect(withNoise[0].regression).toBe(false);

    const outsideNoise = compareProfiles([100], [110], {
      regressionThreshold: 0.05,
      noiseFloor: 2,
    });
    expect(outsideNoise[0].withinNoise).toBe(false);
    expect(outsideNoise[0].regression).toBe(true);
  });

  it('flags a new cost on a previously zero metric above the noise floor', () => {
    expect(compareProfiles([0], [10]).at(0)?.regression).toBe(true);
    expect(compareProfiles([0], [1], { noiseFloor: 2 }).at(0)?.regression).toBe(false);
  });

  it('derives the noise floor from sampling calibration', () => {
    expect(noiseFloorFromSampling({ overheadMsPerSample: 0.25 })).toBe(0.5);
    expect(noiseFloorFromSampling(undefined)).toBe(0);
    expect(noiseFloorFromSampling({ overheadMsPerSample: Number.NaN })).toBe(0);
  });

  it('compares series of different lengths against zero', () => {
    const deltas = compareProfiles([10], [10, 25]);
    expect(deltas).toHaveLength(2);
    expect(deltas[1]).toMatchObject({ before: 0, after: 25, delta: 25, regression: true });
  });
});

describe('compareAggregatedProfiles', () => {
  it('aligns spans by id and reports added, removed and changed spans', () => {
    const before = [span('a', 100), span('b', 50), span('removed', 20)];
    const after = [span('a', 140), span('b', 51), span('added', 30)];

    const deltas = compareAggregatedProfiles(before, after, { noiseFloor: 2 });
    const byId = new Map(deltas.map((delta) => [delta.spanId, delta]));

    expect(byId.get('a')).toMatchObject({ delta: 40, regression: true, withinNoise: false });
    expect(byId.get('b')).toMatchObject({ delta: 1, regression: false, withinNoise: true });
    expect(byId.get('removed')).toMatchObject({ before: 20, after: 0, regression: false });
    expect(byId.get('added')).toMatchObject({ before: 0, after: 30, regression: true });
  });

  it('returns no deltas when both profiles are empty', () => {
    expect(compareAggregatedProfiles([], [])).toEqual([]);
  });

  it('labels isolated large deltas as outliers without changing regression labels', () => {
    const deltas = compareProfiles([10, 10, 10, 10], [10, 10, 10, 100]);

    expect(deltas.map((delta) => delta.outlier)).toEqual([false, false, false, true]);
    expect(deltas[3].regression).toBe(true);
  });

  it('keeps delta percentages finite for very large finite metrics', () => {
    const [delta] = compareProfiles([1], [Number.MAX_VALUE]);

    expect(delta.delta).toBe(Number.MAX_VALUE - 1);
    expect(delta.deltaPct).toBe(Number.MAX_VALUE);
    expect(Number.isFinite(delta.deltaPct)).toBe(true);
    expect(delta.outlier).toBe(false);
  });
});
