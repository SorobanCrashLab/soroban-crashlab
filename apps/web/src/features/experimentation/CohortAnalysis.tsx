/*
 * CohortAnalysis — #2299 / #2477
 * Cohort segmentation across workspaces/users with adoption + exposure charts.
 *
 * #2477: adds minimum-sample guards so small cohorts show a "not enough data"
 * state rather than potentially misleading metrics.
 */

import {
  DEFAULT_STATISTICAL_GUARD_CONFIG,
  type StatisticalGuardConfig,
} from '@/lib/analytics/statistical-significance';
import { type CohortReportMetrics } from '@/lib/analytics/cohorts';

export interface CohortAnalysisProps {
  cohorts?: CohortReportMetrics[];
  /** Override minimum sample thresholds. Defaults to DEFAULT_STATISTICAL_GUARD_CONFIG. */
  config?: Partial<StatisticalGuardConfig>;
}

export default function CohortAnalysis({
  cohorts = [],
  config = {},
}: CohortAnalysisProps) {
  const minSampleSize =
    config.minSampleSize ?? DEFAULT_STATISTICAL_GUARD_CONFIG.minSampleSize;

  return (
    <section aria-label="Cohort analysis">
      {cohorts.length === 0 && (
        <p role="status">No cohort data available.</p>
      )}
      {cohorts.map((cohort) => {
        const hasEnoughData = cohort.size >= minSampleSize;
        return (
          <article key={cohort.key} aria-label={`Cohort: ${cohort.key}`}>
            <h3>{cohort.key}</h3>
            <dl>
              <dt>Sample size</dt>
              <dd>
                {cohort.size}
                {!hasEnoughData && (
                  <span
                    role="status"
                    aria-label="Insufficient data"
                    data-testid="insufficient-data-badge"
                  >
                    {' '}
                    — not enough data (min {minSampleSize})
                  </span>
                )}
              </dd>
              {hasEnoughData ? (
                <>
                  <dt>Exposure rate</dt>
                  <dd>{(cohort.exposureRate * 100).toFixed(1)}%</dd>
                  <dt>Failure rate</dt>
                  <dd>{(cohort.failureRate * 100).toFixed(1)}%</dd>
                  <dt>Avg duration</dt>
                  <dd>{cohort.avgDurationMs.toFixed(0)} ms</dd>
                </>
              ) : (
                <dd role="status" data-testid="cohort-no-verdict">
                  Impact metrics hidden until minimum sample size is reached.
                </dd>
              )}
            </dl>
          </article>
        );
      })}
    </section>
  );
}
