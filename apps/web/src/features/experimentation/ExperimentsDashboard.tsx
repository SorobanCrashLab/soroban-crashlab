/*
 * ExperimentsDashboard — #2299 / #2477
 * Phase 1 scaffold: flag/experiment registry views (variants, targeting,
 * rollout stages, owners, change history).
 *
 * #2477: variant summaries now require a minimum sample size and display
 * a confidence level before showing any win/loss verdict. Small samples
 * show a "not enough data" state instead.
 */

import type { Experiment, VariantReportSummary } from '@/lib/analytics/experimentation';
import {
  classifyImpact,
  formatConfidence,
  verdictLabel,
  DEFAULT_STATISTICAL_GUARD_CONFIG,
  type StatisticalGuardConfig,
} from '@/lib/analytics/statistical-significance';

export interface ExperimentsDashboardProps {
  experiments: Experiment[];
  /**
   * Per-experiment variant summaries, keyed by experiment id.
   * When absent, only the registry metadata is shown.
   */
  variantSummaries?: Record<string, VariantReportSummary[]>;
  /** Override statistical guard thresholds. */
  config?: Partial<StatisticalGuardConfig>;
}

export default function ExperimentsDashboard({
  experiments,
  variantSummaries = {},
  config = {},
}: ExperimentsDashboardProps) {
  return (
    <main>
      <h1>Experiments</h1>
      {experiments.map((e) => {
        const summaries = variantSummaries[e.id] ?? [];
        const control = summaries.find((s) => s.variant === 'control');

        return (
          <article key={e.id}>
            <h2>{e.name}</h2>
            <p>
              {e.status} · owner {e.owner} · {e.variants.length} variant(s)
            </p>
            {summaries.length > 0 && (
              <table aria-label={`Variant results for ${e.name}`}>
                <thead>
                  <tr>
                    <th scope="col">Variant</th>
                    <th scope="col">Samples</th>
                    <th scope="col">Completion rate</th>
                    <th scope="col">Confidence</th>
                    <th scope="col">Impact</th>
                  </tr>
                </thead>
                <tbody>
                  {summaries.map((s) => {
                    const isControl = s.variant === 'control' || control == null;

                    if (isControl || control == null) {
                      const minSampleSize =
                        config.minSampleSize ??
                        DEFAULT_STATISTICAL_GUARD_CONFIG.minSampleSize;
                      const hasEnoughData = s.sampleCount >= minSampleSize;
                      return (
                        <tr key={s.variant}>
                          <td>{s.variant} (control)</td>
                          <td>{s.sampleCount}</td>
                          <td>
                            {hasEnoughData
                              ? `${(s.completionRate * 100).toFixed(1)}%`
                              : '—'}
                          </td>
                          <td>—</td>
                          <td
                            data-testid={
                              hasEnoughData ? 'control-baseline' : 'insufficient-data'
                            }
                          >
                            {hasEnoughData
                              ? 'Baseline'
                              : `Not enough data (min ${minSampleSize})`}
                          </td>
                        </tr>
                      );
                    }

                    const result = classifyImpact(
                      Math.round(control.completionRate * control.sampleCount),
                      control.sampleCount,
                      Math.round(s.completionRate * s.sampleCount),
                      s.sampleCount,
                      config,
                    );

                    return (
                      <tr key={s.variant}>
                        <td>{s.variant}</td>
                        <td>{s.sampleCount}</td>
                        <td>
                          {result.hasEnoughData
                            ? `${(s.completionRate * 100).toFixed(1)}%`
                            : '—'}
                        </td>
                        <td data-testid="confidence-display">
                          {result.hasEnoughData
                            ? formatConfidence(result.confidence)
                            : '—'}
                        </td>
                        <td
                          data-testid="impact-verdict"
                          data-verdict={result.verdict}
                        >
                          {verdictLabel(result.verdict)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </article>
        );
      })}
    </main>
  );
}
