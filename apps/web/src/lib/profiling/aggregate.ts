/*
 * aggregate.ts — #2297 / HRD-086
 * Aggregate 1M+ profile samples/spans for flamechart/timeline views with
 * deterministic, adaptive sampling and calibrated overhead accounting.
 *
 * Instrumentation itself costs time. If every span is recorded unconditionally,
 * short invocations are dominated by the recorder and the profile lies about
 * where time went. The sampler therefore:
 *   1. always records short calls (below `alwaysSampleBelowMs`) so they are
 *      never lost or statistically distorted;
 *   2. samples long calls deterministically with a rate that adapts to the
 *      measured per-sample overhead, keeping instrumentation within
 *      `overheadBudgetRatio` of observed time;
 *   3. bounds retained spans with a hard `maxSamples` cap;
 *   4. subtracts the known per-sample overhead from recorded durations, with a
 *      zero floor, and reports the resulting overhead ratio.
 */

import type { SamplingMetadata } from './normalize';

export interface ProfileSample {
  spanId: string;
  name?: string;
  durationMs?: number;
  cpuMs?: number;
  memoryBytes?: number;
  ledgerReads?: number;
  ledgerWrites?: number;
}

export const PROFILE_METRIC_UNITS = {
  durationMs: 'ms',
  cpuMs: 'ms',
  memoryBytes: 'bytes',
  ledgerReads: 'count',
  ledgerWrites: 'count',
} as const;

export interface AggregatedSpan {
  id: string;
  name: string;
  units: typeof PROFILE_METRIC_UNITS;
  durationMs: number;
  cpuMs: number;
  memoryBytes: number;
  ledgerReads: number;
  ledgerWrites: number;
  /** Number of retained samples folded into this span. */
  samples: number;
}

export interface SamplingOptions {
  /** Hard upper bound on retained spans. Short spans take priority. */
  maxSamples?: number;
  /** Spans shorter than this (ms) are always recorded verbatim. */
  alwaysSampleBelowMs?: number;
  /** Ceiling for instrumentation overhead as a fraction of observed time. */
  overheadBudgetRatio?: number;
  /** Cost of recording one sample in ms, from `measureInstrumentationOverhead`. */
  overheadMsPerSample?: number;
  /** Deterministic seed for sampling decisions. */
  seed?: number;
}

export interface ResolvedSamplingOptions {
  maxSamples: number;
  alwaysSampleBelowMs: number;
  overheadBudgetRatio: number;
  overheadMsPerSample: number;
  seed: number;
}

export interface AggregateResult {
  spans: AggregatedSpan[];
  sampling: SamplingMetadata;
}

export const DEFAULT_SAMPLING_OPTIONS: ResolvedSamplingOptions = {
  maxSamples: 10_000,
  alwaysSampleBelowMs: 2,
  overheadBudgetRatio: 0.02,
  overheadMsPerSample: 0,
  seed: 0x9e3779b9,
};

function resolveOptions(options: SamplingOptions = {}): ResolvedSamplingOptions {
  const maxSamples = Math.max(
    1,
    Math.floor(options.maxSamples ?? DEFAULT_SAMPLING_OPTIONS.maxSamples),
  );
  const alwaysSampleBelowMs = Math.max(
    0,
    options.alwaysSampleBelowMs ?? DEFAULT_SAMPLING_OPTIONS.alwaysSampleBelowMs,
  );
  const rawBudget = options.overheadBudgetRatio ?? DEFAULT_SAMPLING_OPTIONS.overheadBudgetRatio;
  const overheadBudgetRatio = Math.min(1, Math.max(0, rawBudget));
  const rawOverhead = options.overheadMsPerSample ?? DEFAULT_SAMPLING_OPTIONS.overheadMsPerSample;
  const overheadMsPerSample =
    Number.isFinite(rawOverhead) && rawOverhead > 0 ? rawOverhead : 0;
  const seed = ((options.seed ?? DEFAULT_SAMPLING_OPTIONS.seed) >>> 0) || 1;
  return {
    maxSamples,
    alwaysSampleBelowMs,
    overheadBudgetRatio,
    overheadMsPerSample,
    seed,
  };
}

/** Deterministic [0, 1) hash of a span id and seed (FNV-1a + avalanche mix). */
function unitHash(key: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return (hash >>> 0) / 0x1_0000_0000;
}

function durationOf(sample: ProfileSample): number {
  const duration = sample.durationMs;
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 0;
}

function addFinite(left: number, right: number): number {
  const sum = left + right;
  return Number.isFinite(sum) ? sum : Math.sign(sum) * Number.MAX_VALUE;
}

function overheadRatioFor(
  retainedCount: number,
  overheadMsPerSample: number,
  observedMs: number,
): number {
  if (retainedCount === 0 || overheadMsPerSample === 0) return 0;
  if (observedMs <= 0) return Number.MAX_VALUE;
  const ratio = (overheadMsPerSample / observedMs) * retainedCount;
  return Number.isFinite(ratio) ? ratio : Number.MAX_VALUE;
}

interface PlannedSample {
  sample: ProfileSample;
  hash: number;
  sampled: boolean;
}

/**
 * Chooses which samples to retain.
 *
 * The rate for long spans is the strictest of three bounds: the overhead
 * budget, the `maxSamples` cap and 1 (never upsample). Selection is a
 * deterministic hash of the span id so repeated aggregation of the same trace
 * retains the same spans.
 */
function planSamples(
  samples: ProfileSample[],
  options: ResolvedSamplingOptions,
  observedMs: number,
): {
  short: ProfileSample[];
  selectedLong: ProfileSample[];
  sampleRate: number;
} {
  const short: ProfileSample[] = [];
  const long: PlannedSample[] = [];

  for (const sample of samples) {
    if (durationOf(sample) < options.alwaysSampleBelowMs) {
      short.push(sample);
      continue;
    }
    long.push({
      sample,
      hash: unitHash(sample.spanId, options.seed),
      sampled: false,
    });
  }

  // Short calls take priority under the hard cap; long calls fill what is left.
  const retainedShort = short.slice(0, options.maxSamples);
  const longBudget = Math.max(0, options.maxSamples - retainedShort.length);

  if (long.length === 0) {
    return { short: retainedShort, selectedLong: [], sampleRate: 1 };
  }
  if (longBudget === 0) {
    return { short: retainedShort, selectedLong: [], sampleRate: 0 };
  }

  let affordableCap = longBudget;
  if (options.overheadMsPerSample > 0) {
    affordableCap = Math.min(
      affordableCap,
      observedMs > 0
        ? Math.max(
            0,
            Math.floor((options.overheadBudgetRatio * observedMs) / options.overheadMsPerSample),
          )
        : 0,
    );
  }

  const rate = Math.max(0, Math.min(1, affordableCap / long.length));
  const candidates = long
    .filter((entry) => entry.hash < rate)
    .sort((a, b) => a.hash - b.hash)
    .slice(0, affordableCap);

  return {
    short: retainedShort,
    selectedLong: candidates.map((entry) => entry.sample),
    sampleRate: rate,
  };
}

function emptySpan(id: string, name: string): AggregatedSpan {
  return {
    id,
    name,
    units: PROFILE_METRIC_UNITS,
    durationMs: 0,
    cpuMs: 0,
    memoryBytes: 0,
    ledgerReads: 0,
    ledgerWrites: 0,
    samples: 0,
  };
}

/**
 * Aggregates samples and returns both the folded spans and the sampling report
 * (rate, retained counts and measured overhead).
 */
export function aggregateProfileWithReport(
  samples: ProfileSample[],
  options: SamplingOptions = {},
): AggregateResult {
  const resolved = resolveOptions(options);
  const safeSamples = Array.isArray(samples) ? samples : [];

  let observedMs = 0;
  for (const sample of safeSamples) observedMs = addFinite(observedMs, durationOf(sample));

  const { short, selectedLong, sampleRate } = planSamples(safeSamples, resolved, observedMs);
  const retained = [...short, ...selectedLong];

  const byId = new Map<string, AggregatedSpan>();
  for (const sample of retained) {
    const id = typeof sample.spanId === 'string' && sample.spanId ? sample.spanId : 'unknown';
    const span = byId.get(id) ?? emptySpan(id, sample.name ?? id);
    const rawDuration = durationOf(sample);
    // Subtract the cost the recorder added to the call, never below zero.
    const compensated =
      resolved.overheadMsPerSample > 0
        ? Math.max(0, rawDuration - resolved.overheadMsPerSample)
        : rawDuration;
    span.durationMs = addFinite(span.durationMs, compensated);
    span.cpuMs = addFinite(
      span.cpuMs,
      typeof sample.cpuMs === 'number' && Number.isFinite(sample.cpuMs) ? sample.cpuMs : 0,
    );
    span.memoryBytes = addFinite(
      span.memoryBytes,
      typeof sample.memoryBytes === 'number' && Number.isFinite(sample.memoryBytes)
        ? sample.memoryBytes
        : 0,
    );
    span.ledgerReads = addFinite(
      span.ledgerReads,
      typeof sample.ledgerReads === 'number' && Number.isFinite(sample.ledgerReads)
        ? sample.ledgerReads
        : 0,
    );
    span.ledgerWrites = addFinite(
      span.ledgerWrites,
      typeof sample.ledgerWrites === 'number' && Number.isFinite(sample.ledgerWrites)
        ? sample.ledgerWrites
        : 0,
    );
    span.samples += 1;
    byId.set(id, span);
  }

  const retainedCount = retained.length;
  const overheadRatio = overheadRatioFor(
    retainedCount,
    resolved.overheadMsPerSample,
    observedMs,
  );

  const sampling: SamplingMetadata = {
    sampleRate,
    sampledSpans: selectedLong.length,
    alwaysSampledSpans: short.length,
    totalSpans: safeSamples.length,
    overheadMsPerSample: resolved.overheadMsPerSample,
    overheadRatio,
    overheadBudgetRatio: resolved.overheadBudgetRatio,
    budgetExceeded: overheadRatio > resolved.overheadBudgetRatio,
    maxSamples: resolved.maxSamples,
  };

  return { spans: [...byId.values()], sampling };
}

/** Backwards-compatible aggregate returning only the folded spans. */
export function aggregateProfile(
  samples: ProfileSample[],
  options: SamplingOptions = {},
): AggregatedSpan[] {
  return aggregateProfileWithReport(samples, options).spans;
}
