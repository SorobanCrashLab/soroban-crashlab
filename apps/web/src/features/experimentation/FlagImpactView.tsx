/*
 * FlagImpactView — #2299 / #2477
 * Rollout dashboards per flag/experiment with exposure timelines and
 * cohort breakdowns.
 *
 * #2477: adds statistical guards — a minimum sample size is required and
 * confidence is displayed before any impact verdict is shown.
 */

import {
  classifyImpact,
  formatConfidence,
  verdictLabel,
  DEFAULT_STATISTICAL_GUARD_CONFIG,
  type StatisticalGuardConfig,
  type ImpactAnalysisResult,
} from '@/lib/analytics/statistical-significance';

export interface FlagMetrics {
  /** Total observations in the control group (flag off). */
  controlTrials: number;
  /** Events of interest (e.g. completions) in the control group. */
  controlSuccesses: number;
  /** Total observations in the treatment group (flag on). */
  treatmentTrials: number;
  /** Events of interest in the treatment group. */
  treatmentSuccesses: number;
}

export interface FlagImpactViewProps {
  flag: string;
  metrics?: FlagMetrics;
  /** Override statistical guard thresholds. */
  config?: Partial<StatisticalGuardConfig>;
}

export default function FlagImpactView({
  flag,
  metrics,
  config = {},
}: FlagImpactViewProps) {
  let result: ImpactAnalysisResult | null = null;

  if (metrics != null) {
    result = classifyImpact(
      metrics.controlSuccesses,
      metrics.controlTrials,
      metrics.treatmentSuccesses,
      metrics.treatmentTrials,
      config,
    );
  }

  const minSampleSize =
    config.minSampleSize ?? DEFAULT_STATISTICAL_GUARD_CONFIG.minSampleSize;
  const confidenceThreshold =
    config.confidenceThreshold ??
    DEFAULT_STATISTICAL_GUARD_CONFIG.confidenceThreshold;

  return (
    <section aria-label={`Flag impact: ${flag}`}>
      <h2>{flag}</h2>

      {result == null && (
        <p role="status">No metrics available for this flag.</p>
      )}

      {result != null && !result.hasEnoughData && (
        <p role="status" data-testid="insufficient-data-notice">
          Not enough data — each group needs at least {minSampleSize} observations
          before impact can be reported. Control:{' '}
          {metrics!.controlTrials} / Treatment: {metrics!.treatmentTrials}.
        </p>
      )}

      {result != null && result.hasEnoughData && (
        <dl>
          <dt>Impact</dt>
          <dd data-testid="impact-verdict" data-verdict={result.verdict}>
            {verdictLabel(result.verdict)}
          </dd>

          <dt>Confidence</dt>
          <dd data-testid="confidence-display">
            {formatConfidence(result.confidence)} (threshold:{' '}
            {formatConfidence(confidenceThreshold)})
          </dd>

          <dt>Absolute difference</dt>
          <dd>
            {result.absoluteDiff >= 0 ? '+' : ''}
            {(result.absoluteDiff * 100).toFixed(2)} pp
          </dd>

          {!Number.isNaN(result.relativeLift) && (
            <>
              <dt>Relative lift</dt>
              <dd>
                {result.relativeLift >= 0 ? '+' : ''}
                {(result.relativeLift * 100).toFixed(1)}%
              </dd>
            </>
          )}
        </dl>
      )}
    </section>
  );
}
