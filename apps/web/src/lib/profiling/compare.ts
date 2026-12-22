/*
 * compare.ts — #2297 / HRD-086
 * Comparative profiling A/B: absolute/relative deltas with regression flags
 * (#019/#067). Deltas inside the measured instrumentation noise floor are
 * flagged as noise instead of regressions.
 */

import type { AggregatedSpan } from './aggregate';
import type { SamplingMetadata } from './normalize';

export interface ProfileDelta {
  spanId: string;
  before: number;
  after: number;
  delta: number;
  /** Percentage change relative to `before`; 0 when `before` is 0. */
  deltaPct: number;
  regression: boolean;
  /** True when the delta is within the instrumentation noise floor. */
  withinNoise: boolean;
  /** True when the absolute delta lies beyond the series' Tukey upper fence. */
  outlier: boolean;
}

export interface CompareOptions {
  /** Relative increase that counts as a regression (0.1 = +10%). */
  regressionThreshold?: number;
  /** Absolute delta (in the metric's unit) treated as instrumentation noise. */
  noiseFloor?: number;
}

const DEFAULT_REGRESSION_THRESHOLD = 0.1;

function classifyDelta(
  before: number,
  after: number,
  options: CompareOptions,
): Pick<ProfileDelta, 'delta' | 'deltaPct' | 'regression' | 'withinNoise'> {
  const threshold = options.regressionThreshold ?? DEFAULT_REGRESSION_THRESHOLD;
  const noiseFloor = Math.max(0, options.noiseFloor ?? 0);
  const rawDelta = after - before;
  const delta = Number.isFinite(rawDelta)
    ? rawDelta
    : after >= before
      ? Number.MAX_VALUE
      : -Number.MAX_VALUE;
  const rawDeltaPct = before !== 0 ? (delta / before) * 100 : 0;
  const deltaPct = Number.isFinite(rawDeltaPct)
    ? rawDeltaPct
    : Math.sign(rawDeltaPct) * Number.MAX_VALUE;
  const withinNoise = Math.abs(delta) <= noiseFloor;
  let regression = false;
  if (!withinNoise && delta > 0) {
    regression = before === 0 ? true : after > before * (1 + threshold);
  }
  return { delta, deltaPct, regression, withinNoise };
}

function percentile(sortedValues: number[], fraction: number): number {
  const position = (sortedValues.length - 1) * fraction;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const lower = sortedValues[lowerIndex];
  const upper = sortedValues[upperIndex];
  return lower + (upper - lower) * (position - lowerIndex);
}

function labelOutliers(deltas: ProfileDelta[]): ProfileDelta[] {
  if (deltas.length < 4) return deltas;
  const absoluteDeltas = deltas.map((delta) => Math.abs(delta.delta)).sort((a, b) => a - b);
  const firstQuartile = percentile(absoluteDeltas, 0.25);
  const thirdQuartile = percentile(absoluteDeltas, 0.75);
  const upperFence = thirdQuartile + 1.5 * (thirdQuartile - firstQuartile);

  return deltas.map((delta) => ({
    ...delta,
    outlier: Math.abs(delta.delta) > upperFence,
  }));
}

/**
 * Compares two ordered metric series. Index pairs that exist on only one side
 * are compared against 0, matching the original behaviour.
 */
export function compareProfiles(
  before: number[],
  after: number[],
  options: CompareOptions = {},
): ProfileDelta[] {
  const byIndex = new Map(before.map((value, index) => [index, value]));
  return labelOutliers(
    after.map((afterValue, index) => {
      const beforeValue = byIndex.get(index) ?? 0;
      return {
        spanId: String(index),
        before: beforeValue,
        after: afterValue,
        outlier: false,
        ...classifyDelta(beforeValue, afterValue, options),
      };
    }),
  );
}

/**
 * Derives a noise floor from sampler calibration: two samples of
 * instrumentation overhead are below the resolution of the profiler.
 */
export function noiseFloorFromSampling(
  sampling?: Pick<SamplingMetadata, 'overheadMsPerSample'>,
): number {
  if (!sampling || !Number.isFinite(sampling.overheadMsPerSample)) return 0;
  return Math.max(0, sampling.overheadMsPerSample) * 2;
}

/**
 * Compares two aggregated profiles by span id, including spans that appear on
 * only one side (before or after 0).
 */
export function compareAggregatedProfiles(
  before: AggregatedSpan[],
  after: AggregatedSpan[],
  options: CompareOptions = {},
): ProfileDelta[] {
  const beforeById = new Map(before.map((span) => [span.id, span.durationMs]));
  const afterById = new Map(after.map((span) => [span.id, span.durationMs]));
  const ids = [...new Set([...beforeById.keys(), ...afterById.keys()])].sort();

  return labelOutliers(
    ids.map((spanId) => {
      const beforeValue = beforeById.get(spanId) ?? 0;
      const afterValue = afterById.get(spanId) ?? 0;
      return {
        spanId,
        before: beforeValue,
        after: afterValue,
        outlier: false,
        ...classifyDelta(beforeValue, afterValue, options),
      };
    }),
  );
}
