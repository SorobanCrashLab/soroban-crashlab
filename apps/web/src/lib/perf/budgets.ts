/**
 * Client web-vitals budgets.
 *
 * Budgets are only meaningful against a production build: a development server
 * ships unminified modules, source maps and HMR hooks that inflate every route,
 * so a dev measurement can neither prove a regression nor clear one. Every
 * evaluation therefore carries the measurement source, and only `production`
 * measurements can fail a budget — dev/test measurements are advisory.
 *
 * Build-output budgets (first-load JS, RSC payload) are a separate, deterministic
 * ratchet defined in `apps/web/perf-budgets.json` and enforced on `next build`
 * output by `scripts/perf-harness.mjs` in the `perf-budget` CI job.
 */

export const PERF_BUDGET_VERSION = 1;

export type VitalMetricName = "LCP" | "CLS" | "INP" | "TTFB";

export type MeasurementSource = "production" | "development" | "test" | "unknown";

export interface PerfBudget {
  metric: VitalMetricName;
  route: string;
  threshold: number;
}

export interface BudgetEvaluation {
  metric: VitalMetricName;
  route: string;
  value: number;
  threshold: number;
  withinBudget: boolean;
  /** True only when the measurement came from a production build. */
  enforced: boolean;
  /**
   * `pass` within budget, `fail` a production breach, `advisory` a breach on a
   * non-production measurement (reported, never blocking).
   */
  status: "pass" | "fail" | "advisory";
  /** Percentage over the threshold; 0 when within budget. */
  overagePct: number;
}

export interface BudgetOptions {
  source?: MeasurementSource;
  budgets?: readonly PerfBudget[];
}

const DEFAULT_BUDGETS: readonly PerfBudget[] = [
  { metric: "LCP", route: "*", threshold: 2500 },
  { metric: "CLS", route: "*", threshold: 0.1 },
  { metric: "INP", route: "*", threshold: 200 },
  { metric: "TTFB", route: "*", threshold: 800 },
];

/**
 * Maps `NODE_ENV` to a measurement source. Anything other than an explicit
 * production build is treated as non-production so a misconfigured environment
 * can never hard-fail a budget with dev-server numbers.
 */
export function resolveMeasurementSource(nodeEnv: string | undefined): MeasurementSource {
  if (nodeEnv === "production") return "production";
  if (nodeEnv === "development") return "development";
  if (nodeEnv === "test") return "test";
  return "unknown";
}

function findBudget(
  metric: VitalMetricName,
  route: string,
  budgets: readonly PerfBudget[] = DEFAULT_BUDGETS,
): PerfBudget | undefined {
  return (
    budgets.find((entry) => entry.metric === metric && entry.route === route) ??
    budgets.find((entry) => entry.metric === metric && entry.route === "*")
  );
}

/**
 * Evaluates a metric against its budget, recording whether the measurement is
 * production-grade and therefore enforceable.
 */
export function evaluateBudget(
  metric: VitalMetricName,
  value: number,
  route: string,
  options: BudgetOptions = {},
): BudgetEvaluation {
  const source = options.source ?? resolveMeasurementSource(process.env.NODE_ENV);
  const enforced = source === "production";
  const budget = findBudget(metric, route, options.budgets);

  if (!budget) {
    return {
      metric,
      route,
      value,
      threshold: Number.POSITIVE_INFINITY,
      withinBudget: true,
      enforced,
      status: "pass",
      overagePct: 0,
    };
  }

  const withinBudget = value <= budget.threshold;
  const overagePct =
    withinBudget || budget.threshold <= 0
      ? 0
      : ((value - budget.threshold) / budget.threshold) * 100;

  return {
    metric,
    route,
    value,
    threshold: budget.threshold,
    withinBudget,
    enforced,
    status: withinBudget ? "pass" : enforced ? "fail" : "advisory",
    overagePct,
  };
}

/**
 * Backwards-compatible boolean check. Returns whether the value is within the
 * budget; callers that need enforcement status should use `evaluateBudget`.
 */
export function checkBudget(
  metric: VitalMetricName,
  value: number,
  route: string,
  options: BudgetOptions = {},
): boolean {
  return evaluateBudget(metric, value, route, options).withinBudget;
}
