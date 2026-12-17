# Performance budgets on production builds

Performance budgets are only meaningful against a production build. A
development server ships unminified modules, source maps and HMR hooks that
inflate every route, so a dev measurement can neither prove a regression nor
clear one. Budget enforcement therefore has two layers, both tied to
production output.

## Build-output budgets (required CI gate)

`apps/web/perf-budgets.json` is the committed, reviewable baseline for each
route's first-load JS, route-only JS, RSC payload and (when recorded) timing
metrics. The required **`perf-budget`** job in `.github/workflows/web-gate.yml`
runs on every PR:

```yaml
- name: Build production bundle
  run: pnpm --dir apps/web run build
- name: Enforce per-route budgets against committed baseline
  working-directory: apps/web
  run: node scripts/perf-harness.mjs --check
```

`scripts/perf-harness.mjs --check` reads the optimized build's manifests
(`client-reference-manifest` / `app-build-manifest`), measures every route,
and compares it to the baseline:

- **Regression**: measured value over budget + tolerance → exit `1`.
- **Missing budget**: an emitted route absent from `perf-budgets.json` → fail.
- **Missing measurement**: a budgeted route absent from the build → fail.
- **Timing metrics** remain advisory in this offline job; the scheduled
  `perf-harness.yml` records them against a running server/browser and
  `--enforce-timing` turns them into failures.

### Updating the baseline

Budgets are a ratchet: lowering a value happens automatically, raising one
requires review:

```bash
pnpm --dir apps/web run build
pnpm --dir apps/web run budget:update -- --allow-increase --reason "why"
pnpm --dir apps/web run perf:check
```

Size metrics are stored rounded up to 256-byte buckets so byte-level build
noise does not saw the baseline up and down. Tests for the comparison and
ratchet logic live in `src/test/perf-harness.test.ts` and
`src/lib/perf/harness.test.ts`.

## Client web-vitals budgets

`src/lib/perf/budgets.ts` evaluates runtime metrics (`LCP`, `CLS`, `INP`,
`TTFB`) against versioned thresholds (`PERF_BUDGET_VERSION = 1`):

| Metric | Default budget |
| --- | --- |
| LCP | 2500 ms |
| CLS | 0.1 |
| INP | 200 ms |
| TTFB | 800 ms |

Route-specific budgets take precedence over the `*` wildcard.

Every evaluation records a measurement **source** (`production`,
`development`, `test`, `unknown`). Only `source: "production"` measurements
are **enforced**: a breach yields `status: "fail"`, while a breach from a dev
or test build yields `status: "advisory"` with `enforced: false`. A
misconfigured environment can therefore never hard-fail a budget with
dev-server numbers. `resolveMeasurementSource(process.env.NODE_ENV)` maps the
environment, and anything other than an explicit `production` is
non-production.

`evaluateBudget` returns `{ metric, route, value, threshold, withinBudget,
enforced, status, overagePct }`. `checkBudget(metric, value, route, options?)`
remains available as a backwards-compatible boolean (within budget).

## Reporting and marks

- `src/lib/perf/reporter.ts` builds a payload with the measurement source and
  budget evaluation (`buildVitalPayload`) and posts it best-effort to
  `/api/perf-metrics` (`reportVital`). Transport failures are swallowed so
  reporting never breaks the page.
- `src/lib/perf/marks.ts` provides `markStart` / `markEnd`, `clearMarks`,
  `measureSync` and `measureAsync` around the User Timing API. All helpers
  degrade to no-ops / zero duration when `performance` is unavailable and
  record the end mark even when the measured flow throws.

Tests: `budgets.test.ts`, `marks.test.ts`, `reporter.test.ts`,
`harness.test.ts`. The required check is also listed in
`docs/CI_REQUIRED_CHECKS.md`.
