/*
 * statistical-significance.ts — #2477
 * Statistical guards for experiment impact analysis.
 *
 * Prevents false positives by requiring minimum sample sizes and
 * computing a two-proportion z-test confidence level before showing
 * any win/loss verdict on a metric.
 *
 * All thresholds are configurable via StatisticalGuardConfig so callers
 * can adjust them without touching this module.
 */

/** Configurable thresholds for significance analysis. */
export interface StatisticalGuardConfig {
  /**
   * Minimum number of observations per variant before any comparison is shown.
   * Below this, the result is "insufficient-data". Default: 100.
   */
  minSampleSize: number;

  /**
   * Required confidence level (0–1) to declare a result significant.
   * Maps to a two-tailed z-test at α = 1 - confidenceThreshold.
   * Default: 0.95 (95 %).
   */
  confidenceThreshold: number;
}

export const DEFAULT_STATISTICAL_GUARD_CONFIG: StatisticalGuardConfig = {
  minSampleSize: 100,
  confidenceThreshold: 0.95,
};

export type ImpactVerdict =
  | 'insufficient-data'
  | 'no-significant-effect'
  | 'significant-improvement'
  | 'significant-regression';

/** Full result returned by classifyImpact. */
export interface ImpactAnalysisResult {
  verdict: ImpactVerdict;
  /**
   * Confidence level in [0, 1]. This is `1 - p-value` for the two-tailed
   * z-test, or 0 when the sample is too small to compute.
   */
  confidence: number;
  /** Absolute difference between treatment and control rates. */
  absoluteDiff: number;
  /** Relative lift: (treatment - control) / control. NaN when control is 0. */
  relativeLift: number;
  /** Whether both variants cleared the minimum sample threshold. */
  hasEnoughData: boolean;
}

/**
 * Looks up the two-tailed p-value for a standard-normal z statistic using
 * the complementary error function approximation (Abramowitz & Stegun 7.1.26).
 * Accurate to ~1.5 × 10⁻⁷ over the range used here.
 */
function normalCdf(z: number): number {
  // P(Z ≤ z) for standard normal.
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const poly =
    t *
    (0.319381530 +
      t *
        (-0.356563782 +
          t *
            (1.781477937 +
              t * (-1.821255978 + t * 1.330274429))));
  const upper = poly * Math.exp(-0.5 * z * z) * (1 / Math.sqrt(2 * Math.PI));
  return z >= 0 ? 1 - upper : upper;
}

/**
 * Returns the confidence level (1 − p) for a two-tailed test.
 * Returns 0 when the z-score cannot be computed (zero pooled variance).
 */
export function computeConfidence(
  controlSuccesses: number,
  controlTrials: number,
  treatmentSuccesses: number,
  treatmentTrials: number,
): number {
  if (controlTrials === 0 || treatmentTrials === 0) return 0;

  const p1 = controlSuccesses / controlTrials;
  const p2 = treatmentSuccesses / treatmentTrials;
  const pPooled =
    (controlSuccesses + treatmentSuccesses) / (controlTrials + treatmentTrials);

  const variance = pPooled * (1 - pPooled) * (1 / controlTrials + 1 / treatmentTrials);
  if (variance <= 0) return 0;

  const z = Math.abs(p2 - p1) / Math.sqrt(variance);
  const pValue = 2 * (1 - normalCdf(z));
  return Math.max(0, Math.min(1, 1 - pValue));
}

/**
 * Classifies the impact of a treatment variant against a control variant.
 *
 * @param controlSuccesses  — events of interest in the control group
 * @param controlTrials     — total observations in the control group
 * @param treatmentSuccesses — events of interest in the treatment group
 * @param treatmentTrials   — total observations in the treatment group
 * @param config            — override default thresholds
 */
export function classifyImpact(
  controlSuccesses: number,
  controlTrials: number,
  treatmentSuccesses: number,
  treatmentTrials: number,
  config: Partial<StatisticalGuardConfig> = {},
): ImpactAnalysisResult {
  const { minSampleSize, confidenceThreshold } = {
    ...DEFAULT_STATISTICAL_GUARD_CONFIG,
    ...config,
  };

  const hasEnoughData =
    controlTrials >= minSampleSize && treatmentTrials >= minSampleSize;

  if (!hasEnoughData) {
    return {
      verdict: 'insufficient-data',
      confidence: 0,
      absoluteDiff: 0,
      relativeLift: NaN,
      hasEnoughData: false,
    };
  }

  const controlRate = controlSuccesses / controlTrials;
  const treatmentRate = treatmentSuccesses / treatmentTrials;
  const absoluteDiff = treatmentRate - controlRate;
  const relativeLift = controlRate === 0 ? NaN : absoluteDiff / controlRate;

  const confidence = computeConfidence(
    controlSuccesses,
    controlTrials,
    treatmentSuccesses,
    treatmentTrials,
  );

  if (confidence < confidenceThreshold) {
    return {
      verdict: 'no-significant-effect',
      confidence,
      absoluteDiff,
      relativeLift,
      hasEnoughData: true,
    };
  }

  const verdict: ImpactVerdict =
    absoluteDiff >= 0 ? 'significant-improvement' : 'significant-regression';

  return { verdict, confidence, absoluteDiff, relativeLift, hasEnoughData: true };
}

/** Formats a confidence value as a percentage string, e.g. "95.2%". */
export function formatConfidence(confidence: number): string {
  return `${(confidence * 100).toFixed(1)}%`;
}

/** Human-readable label for a verdict. */
export function verdictLabel(verdict: ImpactVerdict): string {
  switch (verdict) {
    case 'insufficient-data':
      return 'Not enough data';
    case 'no-significant-effect':
      return 'No significant effect';
    case 'significant-improvement':
      return 'Significant improvement';
    case 'significant-regression':
      return 'Significant regression';
  }
}
