/**
 * Web-vitals reporter.
 *
 * Payloads carry the measurement source and the budget evaluation so the
 * collector can distinguish production breaches from advisory dev-server
 * numbers (see `budgets.ts`). Reporting is best-effort: losing a metric must
 * never break the page.
 */
"use client";

import { shouldSample } from "./sampling";
import {
  evaluateBudget,
  resolveMeasurementSource,
  type BudgetEvaluation,
  type MeasurementSource,
} from "./budgets";
import type { VitalMetric } from "./vitals";

export const PERF_METRICS_ENDPOINT = "/api/perf-metrics";

export interface VitalPayload extends VitalMetric {
  source: MeasurementSource;
  budget: BudgetEvaluation;
}

export interface ReportVitalOptions {
  /** Defaults to `NODE_ENV`; pass explicitly when reporting for another build. */
  source?: MeasurementSource;
  /** Injection seam for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/** Builds the JSON payload sent to the collector, including budget status. */
export function buildVitalPayload(
  metric: VitalMetric,
  options: Pick<ReportVitalOptions, "source"> = {},
): VitalPayload {
  const source = options.source ?? resolveMeasurementSource(process.env.NODE_ENV);
  return {
    ...metric,
    source,
    budget: evaluateBudget(metric.name, metric.value, metric.route, { source }),
  };
}

export function reportVital(
  metric: VitalMetric,
  sampleRate = 1,
  options: ReportVitalOptions = {},
): void {
  if (!shouldSample(sampleRate)) return;

  const payload = buildVitalPayload(metric, options);
  const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
  if (!fetchImpl) return;

  void fetchImpl(PERF_METRICS_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    keepalive: true,
  }).catch(() => {
    // best-effort; metric loss is acceptable
  });
}
