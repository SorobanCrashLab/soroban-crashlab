# Profiler sampling and overhead calibration

Instrumentation costs time. When every invocation is recorded unconditionally,
short calls are dominated by the recorder and the profile misreports where time
went. `src/lib/profiling` implements adaptive, deterministic sampling with
reported overhead.

## Measuring overhead

`measureInstrumentationOverhead(iterations, sample, clock?)` times the sampling
callback (one warm-up call is excluded so JIT compilation is not billed) and
returns `{ iterations, totalMs, perSampleMs }`. Pass `perSampleMs` as
`overheadMsPerSample` into the aggregator:

```ts
const { perSampleMs } = measureInstrumentationOverhead(500, () => record(span));
const { spans, sampling } = aggregateProfileWithReport(samples, {
  overheadMsPerSample: perSampleMs,
  overheadBudgetRatio: 0.02,
});
```

## Adaptive sampling rules

`aggregateProfileWithReport(samples, options?)` returns the folded `spans` and
a `sampling` report:

- **Short calls are never sampled**: spans with `durationMs < alwaysSampleBelowMs`
  (default 2 ms) are always recorded, and take priority under the hard cap.
- **Long calls are sampled deterministically** using a hash of the span id and
  `seed`, so repeated aggregation of the same trace retains the same spans and
  the result is independent of input order.
- **Sampling is bounded twice**: by `maxSamples` (default 10 000, a hard cap on
  retained spans) and by the overhead budget. The long-span retention count is
  capped at `floor(overheadBudgetRatio * observedMs / overheadMsPerSample)`, so
  reported overhead stays within the budget whenever short spans alone do not
  exceed it.
- **Durations are compensated**: the per-sample recorder cost is subtracted
  from retained durations with a zero floor, so short calls are not inflated by
  instrumentation.
- **Overhead is reported**: `sampling.overheadMsPerSample`,
  `sampling.overheadRatio`, `sampling.overheadBudgetRatio`,
  `sampling.budgetExceeded` and retained counts (`sampledSpans`,
  `alwaysSampledSpans`, `totalSpans`, `sampleRate`, `maxSamples`).

`aggregateProfile(samples, options?)` remains available when only the folded
spans are needed.

## Comparison against noise

`compareProfiles(before, after, { regressionThreshold?, noiseFloor? })` and
`compareAggregatedProfiles(...)` flag regressions only above the relative
threshold (default 10%) and outside the noise floor. Use
`noiseFloorFromSampling(sampling)` (twice the measured per-sample overhead) so
deltas at the resolution limit of the profiler are reported as `withinNoise`,
not as regressions.

## Schema versioning

`PROFILE_METRIC_SCHEMA_VERSION` is `2` (v2 adds optional `sampling` metadata).
`parseProfilePayload` upgrades v1 payloads and throws on payloads from a newer
schema instead of silently misreading them.

## Calibration tests

- `normalize.test.ts` — normalization, schema upgrade/rejection and
  `measureInstrumentationOverhead` calibration with a fake clock and a real
  recorder workload.
- `aggregate.test.ts` — overhead reporting, adaptive rate reduction, budget
  enforcement, short-call preservation, overhead compensation and bounded /
  deterministic sampling.
- `compare.test.ts` — regression thresholds and noise-floor handling.
