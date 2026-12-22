/*
 * Calibration tests for adaptive sampling and overhead reporting
 * (HRD-086 / #2546).
 */

import { describe, expect, it } from 'vitest';
import {
  aggregateProfile,
  aggregateProfileWithReport,
  PROFILE_METRIC_UNITS,
  type ProfileSample,
} from './aggregate';
import { measureInstrumentationOverhead } from './normalize';

function longSpans(count: number, durationMs: number): ProfileSample[] {
  return Array.from({ length: count }, (_, index) => ({
    spanId: `long-${index}`,
    name: 'execute',
    durationMs,
  }));
}

function shortSpans(count: number, durationMs: number): ProfileSample[] {
  return Array.from({ length: count }, (_, index) => ({
    spanId: `short-${index}`,
    name: 'hook',
    durationMs,
  }));
}

describe('aggregateProfileWithReport — overhead reporting', () => {
  it('reports the measured per-sample overhead and its ratio to observed time', () => {
    const samples = longSpans(100, 100); // 10_000ms observed
    const result = aggregateProfileWithReport(samples, {
      overheadMsPerSample: 0.5,
      overheadBudgetRatio: 0.05,
    });

    expect(result.sampling.overheadMsPerSample).toBe(0.5);
    expect(result.sampling.totalSpans).toBe(100);
    // 100 retained * 0.5ms overhead / 10_000ms observed
    expect(result.sampling.overheadRatio).toBeCloseTo(0.005, 6);
    expect(result.sampling.budgetExceeded).toBe(false);
    expect(result.sampling.sampleRate).toBe(1);
  });

  it('reports unbounded overhead when positive recording cost has no observed time', () => {
    const result = aggregateProfileWithReport(shortSpans(2, 0), {
      overheadMsPerSample: 0.5,
    });

    expect(result.sampling.overheadRatio).toBe(Number.MAX_VALUE);
    expect(result.sampling.budgetExceeded).toBe(true);
  });

  it('keeps huge finite metric totals finite and declares their units', () => {
    const spans = aggregateProfile([
      {
        spanId: 'huge',
        durationMs: Number.MAX_VALUE,
        cpuMs: Number.MAX_VALUE,
        memoryBytes: Number.MAX_VALUE,
      },
      {
        spanId: 'huge',
        durationMs: Number.MAX_VALUE,
        cpuMs: Number.MAX_VALUE,
        memoryBytes: Number.MAX_VALUE,
      },
    ]);

    expect(spans[0]).toMatchObject({
      units: PROFILE_METRIC_UNITS,
      durationMs: Number.MAX_VALUE,
      cpuMs: Number.MAX_VALUE,
      memoryBytes: Number.MAX_VALUE,
    });
    expect(Object.values(spans[0].units)).toEqual(['ms', 'ms', 'bytes', 'count', 'count']);
  });

  it('reports zero overhead accurately for a zero-cost recorder', () => {
    const result = aggregateProfileWithReport(shortSpans(2, 0), {
      overheadMsPerSample: 0,
    });

    expect(result.sampling.overheadMsPerSample).toBe(0);
    expect(result.sampling.overheadRatio).toBe(0);
    expect(result.sampling.budgetExceeded).toBe(false);
  });

  it('adapts the sampling rate down to stay within the overhead budget', () => {
    const samples = longSpans(1_000, 10); // 10_000ms observed
    const result = aggregateProfileWithReport(samples, {
      overheadMsPerSample: 1,
      overheadBudgetRatio: 0.02, // budget allows 200 retained samples
    });

    expect(result.sampling.sampleRate).toBeCloseTo(0.2, 6);
    expect(result.sampling.sampledSpans).toBeLessThanOrEqual(200);
    expect(result.sampling.overheadRatio).toBeLessThanOrEqual(0.02 + 1e-9);
    expect(result.sampling.budgetExceeded).toBe(false);
  });

  it('keeps the full rate when overhead is already within budget', () => {
    const result = aggregateProfileWithReport(longSpans(50, 50), {
      overheadMsPerSample: 0.01,
      overheadBudgetRatio: 0.02,
    });
    expect(result.sampling.sampleRate).toBe(1);
    expect(result.sampling.sampledSpans).toBe(50);
    expect(result.sampling.overheadRatio).toBeLessThan(0.02);
  });

  it('reports budgetExceeded when unavoidable short spans alone exceed the budget', () => {
    // 100 short spans * 1ms overhead = 100ms overhead on 100 * 0.5ms = 50ms observed
    const result = aggregateProfileWithReport(shortSpans(100, 0.5), {
      overheadMsPerSample: 1,
      alwaysSampleBelowMs: 2,
      overheadBudgetRatio: 0.02,
    });
    expect(result.sampling.alwaysSampledSpans).toBe(100);
    expect(result.sampling.overheadRatio).toBeCloseTo(2, 6);
    expect(result.sampling.budgetExceeded).toBe(true);
  });

  it('plugs a real calibration measurement into the aggregation report', () => {
    const calibration = measureInstrumentationOverhead(500, () => {
      void Math.sqrt(2);
    });
    const result = aggregateProfileWithReport(longSpans(200, 25), {
      overheadMsPerSample: calibration.perSampleMs,
      overheadBudgetRatio: 0.02,
    });

    expect(result.sampling.overheadMsPerSample).toBe(calibration.perSampleMs);
    expect(result.sampling.overheadRatio).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(result.sampling.overheadRatio)).toBe(true);
    expect(result.sampling.overheadRatio).toBeLessThanOrEqual(0.02 + 1e-9);
  });
});

describe('aggregateProfileWithReport — short calls are not distorted', () => {
  it('always retains every short call even when long calls are heavily sampled', () => {
    const samples = [...shortSpans(50, 0.5), ...longSpans(2_000, 20)];
    const result = aggregateProfileWithReport(samples, {
      overheadMsPerSample: 1,
      overheadBudgetRatio: 0.01,
      alwaysSampleBelowMs: 2,
    });

    expect(result.sampling.alwaysSampledSpans).toBe(50);
    expect(result.sampling.sampleRate).toBeLessThan(1);
    const shortIds = result.spans.filter((span) => span.id.startsWith('short-'));
    expect(shortIds).toHaveLength(50);
  });

  it('subtracts recorder overhead from durations with a zero floor', () => {
    const result = aggregateProfileWithReport(shortSpans(1, 0.5), {
      alwaysSampleBelowMs: 2,
      overheadMsPerSample: 0.2,
    });
    expect(result.spans[0].durationMs).toBeCloseTo(0.3, 6);

    const floored = aggregateProfileWithReport(shortSpans(1, 0.1), {
      alwaysSampleBelowMs: 2,
      overheadMsPerSample: 1,
    });
    expect(floored.spans[0].durationMs).toBe(0);
  });

  it('folds samples per span id and sums resource fields', () => {
    const spans = aggregateProfile([
      { spanId: 'a', name: 'exec', durationMs: 4, cpuMs: 1, ledgerReads: 2, ledgerWrites: 1 },
      { spanId: 'a', name: 'exec', durationMs: 6, cpuMs: 2, ledgerReads: 1, ledgerWrites: 0 },
      { spanId: 'b', name: 'hook', durationMs: 1, memoryBytes: 1024 },
    ]);

    const a = spans.find((span) => span.id === 'a');
    expect(a).toMatchObject({
      durationMs: 10,
      cpuMs: 3,
      ledgerReads: 3,
      ledgerWrites: 1,
      samples: 2,
    });
    expect(spans.find((span) => span.id === 'b')?.memoryBytes).toBe(1024);
  });
});

describe('aggregateProfileWithReport — bounded and deterministic sampling', () => {
  it('never exceeds maxSamples and gives short spans priority', () => {
    const samples = [...shortSpans(20, 0.5), ...longSpans(5_000, 25)];
    const result = aggregateProfileWithReport(samples, {
      maxSamples: 100,
      alwaysSampleBelowMs: 2,
    });

    const retained = result.spans.reduce((sum, span) => sum + span.samples, 0);
    expect(retained).toBeLessThanOrEqual(100);
    expect(result.sampling.alwaysSampledSpans).toBe(20);
    expect(result.sampling.sampledSpans).toBeLessThanOrEqual(80);
    expect(result.spans.filter((span) => span.id.startsWith('short-'))).toHaveLength(20);
  });

  it('is deterministic for a fixed seed and order-independent for long spans', () => {
    const samples = longSpans(500, 10); // observed 5_000ms
    const options = { maxSamples: 120, seed: 12345, overheadMsPerSample: 0 };

    const first = aggregateProfileWithReport(samples, options);
    const second = aggregateProfileWithReport(samples, options);
    const reversed = aggregateProfileWithReport([...samples].reverse(), options);

    const ids = (result: ReturnType<typeof aggregateProfileWithReport>) =>
      result.spans.map((span) => span.id).sort();

    expect(ids(first)).toEqual(ids(second));
    expect(ids(first)).toEqual(ids(reversed));
    expect(first.spans.reduce((sum, span) => sum + span.samples, 0)).toBeLessThanOrEqual(120);
  });

  it('changes the retained set with a different seed without breaking the cap', () => {
    const samples = longSpans(500, 10);
    const a = aggregateProfileWithReport(samples, { maxSamples: 100, seed: 1 });
    const b = aggregateProfileWithReport(samples, { maxSamples: 100, seed: 2 });

    expect(a.spans.map((span) => span.id)).not.toEqual(b.spans.map((span) => span.id));
    expect(a.spans.length).toBeLessThanOrEqual(100);
    expect(b.spans.length).toBeLessThanOrEqual(100);
  });

  it('handles missing durations and empty inputs without throwing', () => {
    const empty = aggregateProfileWithReport([]);
    expect(empty.spans).toEqual([]);
    expect(empty.sampling.totalSpans).toBe(0);
    expect(empty.sampling.overheadRatio).toBe(0);

    const missing = aggregateProfileWithReport([{ spanId: 'no-duration' }]);
    expect(missing.spans).toHaveLength(1);
    expect(missing.sampling.alwaysSampledSpans).toBe(1);
    expect(missing.spans[0].durationMs).toBe(0);
  });
});
