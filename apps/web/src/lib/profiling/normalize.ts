/*
 * normalize.ts — #2297 / HRD-086
 * Ingest normalized profiling metrics from traces/run summaries/artifacts,
 * with metric schema versioning and instrumentation-overhead calibration.
 */

/**
 * Current profile payload schema version.
 *
 * v1 only carried `metrics`; v2 adds optional `sampling` metadata produced by
 * the adaptive sampler (see `aggregate.ts`). Older payloads still parse.
 */
export const PROFILE_METRIC_SCHEMA_VERSION = 2;

export interface NormalizedMetric {
  spanId: string;
  name: string;
  value: number;
  unit: string;
}

/** Overhead and retention accounting attached to a sampled profile. */
export interface SamplingMetadata {
  /** Fraction of sampled (long) spans retained, in (0, 1]. */
  sampleRate: number;
  /** Long spans retained after sampling. */
  sampledSpans: number;
  /** Spans shorter than the always-sample threshold, retained verbatim. */
  alwaysSampledSpans: number;
  totalSpans: number;
  /** Measured instrumentation cost per retained sample, in milliseconds. */
  overheadMsPerSample: number;
  /** Estimated overhead as a fraction of observed wall time. */
  overheadRatio: number;
  /** Ceiling the sampler adapts against, as a fraction of observed time. */
  overheadBudgetRatio: number;
  /** True when even the retained samples exceed the overhead budget. */
  budgetExceeded: boolean;
  /** Hard cap on retained spans applied by the sampler. */
  maxSamples: number;
}

export interface NormalizedProfile {
  schemaVersion: number;
  metrics: NormalizedMetric[];
  sampling?: SamplingMetadata;
}

export interface OverheadMeasurement {
  iterations: number;
  totalMs: number;
  /** Instrumentation cost of a single sample, in milliseconds. */
  perSampleMs: number;
}

const DEFAULT_CLOCK = (): number =>
  typeof performance !== 'undefined' ? performance.now() : Date.now();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isMetric(value: unknown): value is NormalizedMetric {
  if (!isRecord(value)) return false;
  return (
    typeof value.spanId === 'string' &&
    value.spanId.trim().length > 0 &&
    typeof value.name === 'string' &&
    typeof value.value === 'number' &&
    Number.isFinite(value.value) &&
    typeof value.unit === 'string'
  );
}

function parseSampling(value: unknown): SamplingMetadata | undefined {
  if (!isRecord(value)) return undefined;
  const numeric = [
    'sampleRate',
    'sampledSpans',
    'alwaysSampledSpans',
    'totalSpans',
    'overheadMsPerSample',
    'overheadRatio',
    'overheadBudgetRatio',
    'maxSamples',
  ] as const;
  if (numeric.some((key) => typeof value[key] !== 'number' || !Number.isFinite(value[key]))) {
    return undefined;
  }
  return {
    sampleRate: value.sampleRate as number,
    sampledSpans: value.sampledSpans as number,
    alwaysSampledSpans: value.alwaysSampledSpans as number,
    totalSpans: value.totalSpans as number,
    overheadMsPerSample: value.overheadMsPerSample as number,
    overheadRatio: value.overheadRatio as number,
    overheadBudgetRatio: value.overheadBudgetRatio as number,
    budgetExceeded: value.budgetExceeded === true,
    maxSamples: value.maxSamples as number,
  };
}

/**
 * Returns only well-formed metrics. Malformed entries are dropped rather than
 * coerced, so a corrupt trace cannot poison downstream comparisons.
 */
export function normalizeMetrics(raw: unknown): NormalizedMetric[] {
  const metrics = isRecord(raw) && Array.isArray(raw.metrics) ? raw.metrics : [];
  return metrics.filter(isMetric).map((metric) => ({
    spanId: metric.spanId.trim(),
    name: metric.name,
    value: metric.value,
    unit: metric.unit,
  }));
}

/**
 * Parses a profile payload, upgrading v1 documents and rejecting documents
 * from a newer schema instead of silently misreading their fields.
 */
export function parseProfilePayload(raw: unknown): NormalizedProfile {
  if (!isRecord(raw)) {
    return { schemaVersion: PROFILE_METRIC_SCHEMA_VERSION, metrics: [] };
  }

  const rawVersion = raw.schemaVersion;
  if (typeof rawVersion === 'number' && rawVersion > PROFILE_METRIC_SCHEMA_VERSION) {
    throw new Error(
      `Profile schema version ${rawVersion} is newer than supported version ${PROFILE_METRIC_SCHEMA_VERSION}.`,
    );
  }

  const sampling = parseSampling(raw.sampling);
  return {
    schemaVersion: PROFILE_METRIC_SCHEMA_VERSION,
    metrics: normalizeMetrics(raw),
    ...(sampling ? { sampling } : {}),
  };
}

/**
 * Measures the cost of recording one sample.
 *
 * One unmeasured warm-up iteration runs first so JIT compilation is not billed
 * to the calibration, then `iterations` sampled calls are timed. Callers pass
 * the returned `perSampleMs` to `aggregateProfileWithReport` so the sampler
 * can report its overhead honestly and adapt its rate to stay within budget.
 */
export function measureInstrumentationOverhead(
  iterations: number,
  sample: () => void,
  clock: () => number = DEFAULT_CLOCK,
): OverheadMeasurement {
  const count = Number.isFinite(iterations) ? Math.max(1, Math.floor(iterations)) : 1;
  sample();
  const startedAt = clock();
  for (let index = 0; index < count; index += 1) sample();
  const elapsed = clock() - startedAt;
  const totalMs = Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0;
  return {
    iterations: count,
    totalMs,
    perSampleMs: totalMs / count,
  };
}
