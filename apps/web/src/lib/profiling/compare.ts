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
  const delta = after - before;
  const deltaPct = before !== 0 ? (delta / before) * 100 : 0;
  const withinNoise = Math.abs(delta) <= noiseFloor;
  let regression = false;
  if (!withinNoise && delta > 0) {
    regression = before === 0 ? true : after > before * (1 + threshold);
  }
  return { delta, deltaPct, regression, withinNoise };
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
  return after.map((afterValue, index) => {
    const beforeValue = byIndex.get(index) ?? 0;
    return {
      spanId: String(index),
      before: beforeValue,
      after: afterValue,
      ...classifyDelta(beforeValue, afterValue, options),
    };
  });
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

  return ids.map((spanId) => {
    const beforeValue = beforeById.get(spanId) ?? 0;
    const afterValue = afterById.get(spanId) ?? 0;
    return {
      spanId,
      before: beforeValue,
      after: afterValue,
      ...classifyDelta(beforeValue, afterValue, options),
    };
  });
}
