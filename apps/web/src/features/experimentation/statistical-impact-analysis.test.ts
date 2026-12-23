/*
 * statistical-impact-analysis.test.ts — #2477
 * Tests for the statistical guards that prevent false positives in
 * feature impact analysis.
 *
 * Covers:
 *  - minimum sample threshold (boundary: exactly at, one below, one above)
 *  - confidence computation and display
 *  - win/loss never shown for small samples
 *  - configurable thresholds
 *  - two-proportion z-test accuracy at known values
 */

import { describe, expect, it } from 'vitest';
import {
  classifyImpact,
  computeConfidence,
  formatConfidence,
  verdictLabel,
  DEFAULT_STATISTICAL_GUARD_CONFIG,
} from '@/lib/analytics/statistical-significance';

const MIN = DEFAULT_STATISTICAL_GUARD_CONFIG.minSampleSize; // 100

// ---------------------------------------------------------------------------
// Minimum sample threshold boundary tests
// ---------------------------------------------------------------------------

describe('Minimum sample size threshold', () => {
  it('returns insufficient-data when both groups are below threshold', () => {
    const result = classifyImpact(5, 10, 5, 10);
    expect(result.verdict).toBe('insufficient-data');
    expect(result.hasEnoughData).toBe(false);
    expect(result.confidence).toBe(0);
  });

  it('returns insufficient-data when only control is below threshold', () => {
    // control: MIN - 1 observations, treatment: MIN observations
    const result = classifyImpact(40, MIN - 1, 50, MIN);
    expect(result.verdict).toBe('insufficient-data');
    expect(result.hasEnoughData).toBe(false);
  });

  it('returns insufficient-data when only treatment is below threshold', () => {
    const result = classifyImpact(50, MIN, 40, MIN - 1);
    expect(result.verdict).toBe('insufficient-data');
    expect(result.hasEnoughData).toBe(false);
  });

  it('allows analysis when both groups are exactly at the threshold', () => {
    // 50 successes out of 100 in both groups → no effect
    const result = classifyImpact(50, MIN, 50, MIN);
    expect(result.hasEnoughData).toBe(true);
    expect(result.verdict).not.toBe('insufficient-data');
  });

  it('allows analysis when both groups are above the threshold', () => {
    const result = classifyImpact(60, MIN + 1, 60, MIN + 1);
    expect(result.hasEnoughData).toBe(true);
  });

  it('never shows a win or loss verdict for samples one below threshold', () => {
    // Even if the rates differ, samples below threshold must not yield a verdict.
    const result = classifyImpact(1, MIN - 1, MIN - 2, MIN - 1);
    expect(result.verdict).toBe('insufficient-data');
    expect(result.verdict).not.toBe('significant-improvement');
    expect(result.verdict).not.toBe('significant-regression');
  });
});

// ---------------------------------------------------------------------------
// Configurable thresholds
// ---------------------------------------------------------------------------

describe('Configurable thresholds', () => {
  it('respects a custom minSampleSize', () => {
    // With minSampleSize = 10, groups of 15 should clear the threshold.
    const result = classifyImpact(7, 15, 8, 15, { minSampleSize: 10 });
    expect(result.hasEnoughData).toBe(true);
  });

  it('respects a custom higher minSampleSize', () => {
    // 100 each is below a threshold of 200.
    const result = classifyImpact(50, 100, 50, 100, { minSampleSize: 200 });
    expect(result.verdict).toBe('insufficient-data');
  });

  it('respects a custom confidenceThreshold', () => {
    // Identical rates → no effect regardless of threshold.
    const result = classifyImpact(50, 100, 50, 100, { confidenceThreshold: 0.80 });
    expect(result.verdict).toBe('no-significant-effect');
  });
});

// ---------------------------------------------------------------------------
// Confidence display
// ---------------------------------------------------------------------------

describe('Confidence reporting', () => {
  it('formats confidence as a percentage string', () => {
    expect(formatConfidence(0.952)).toBe('95.2%');
    expect(formatConfidence(0)).toBe('0.0%');
    expect(formatConfidence(1)).toBe('100.0%');
  });

  it('returns confidence 0 when sample size is below threshold', () => {
    const result = classifyImpact(5, 10, 5, 10);
    expect(result.confidence).toBe(0);
  });

  it('returns a confidence in [0, 1] when sample is sufficient', () => {
    const result = classifyImpact(50, MIN, 60, MIN);
    expect(result.confidence).toBeGreaterThanOrEqual(0);
    expect(result.confidence).toBeLessThanOrEqual(1);
  });

  it('returns a high confidence for a very large clear difference', () => {
    // 10 % vs 90 % with 10 000 observations per arm is highly significant.
    const result = classifyImpact(1_000, 10_000, 9_000, 10_000);
    expect(result.confidence).toBeGreaterThan(0.9999);
    expect(result.verdict).toBe('significant-improvement');
  });

  it('returns low confidence (no-significant-effect) for near-identical rates', () => {
    const result = classifyImpact(500, 1_000, 501, 1_000);
    expect(result.verdict).toBe('no-significant-effect');
  });
});

// ---------------------------------------------------------------------------
// computeConfidence accuracy against known values
// ---------------------------------------------------------------------------

describe('computeConfidence two-proportion z-test', () => {
  it('returns 0 for empty groups', () => {
    expect(computeConfidence(0, 0, 0, 0)).toBe(0);
    expect(computeConfidence(5, 0, 5, 10)).toBe(0);
  });

  it('returns 0 for identical rates (zero variance)', () => {
    // Both groups: 50/100. Pooled p = 0.5.
    // z = 0, p-value = 1, confidence = 0.
    const c = computeConfidence(50, 100, 50, 100);
    expect(c).toBeCloseTo(0, 5);
  });

  it('returns near-1 confidence for a large, clear difference', () => {
    const c = computeConfidence(100, 1_000, 900, 1_000);
    expect(c).toBeGreaterThan(0.9999);
  });

  it('stays within [0, 1] for extreme inputs', () => {
    const c1 = computeConfidence(0, 10_000, 10_000, 10_000);
    const c2 = computeConfidence(10_000, 10_000, 0, 10_000);
    expect(c1).toBeGreaterThanOrEqual(0);
    expect(c1).toBeLessThanOrEqual(1);
    expect(c2).toBeGreaterThanOrEqual(0);
    expect(c2).toBeLessThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Verdict labelling
// ---------------------------------------------------------------------------

describe('verdictLabel', () => {
  it('maps every verdict to a non-empty human-readable string', () => {
    const verdicts = [
      'insufficient-data',
      'no-significant-effect',
      'significant-improvement',
      'significant-regression',
    ] as const;
    for (const v of verdicts) {
      expect(verdictLabel(v).length).toBeGreaterThan(0);
    }
  });

  it('maps insufficient-data to "Not enough data"', () => {
    expect(verdictLabel('insufficient-data')).toBe('Not enough data');
  });
});

// ---------------------------------------------------------------------------
// Improvement vs regression direction
// ---------------------------------------------------------------------------

describe('Impact direction', () => {
  it('classifies a higher treatment rate as significant-improvement', () => {
    // 50 % control vs 70 % treatment with large N.
    const result = classifyImpact(500, 1_000, 700, 1_000);
    expect(result.verdict).toBe('significant-improvement');
    expect(result.absoluteDiff).toBeCloseTo(0.2, 5);
  });

  it('classifies a lower treatment rate as significant-regression', () => {
    // 70 % control vs 50 % treatment with large N.
    const result = classifyImpact(700, 1_000, 500, 1_000);
    expect(result.verdict).toBe('significant-regression');
    expect(result.absoluteDiff).toBeCloseTo(-0.2, 5);
  });

  it('reports relative lift as NaN when control rate is 0', () => {
    const result = classifyImpact(0, 1_000, 500, 1_000);
    // Even if significant, relative lift is undefined.
    expect(Number.isNaN(result.relativeLift)).toBe(true);
  });

  it('reports correct relative lift', () => {
    // control 50 %, treatment 75 % → lift = (0.75 - 0.5) / 0.5 = 0.5 (50 %)
    const result = classifyImpact(500, 1_000, 750, 1_000);
    expect(result.relativeLift).toBeCloseTo(0.5, 5);
  });
});
