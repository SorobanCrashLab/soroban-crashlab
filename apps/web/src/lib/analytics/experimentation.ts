/*
 * experimentation.ts — #2299
 * Flag/experiment registry models: variants, targeting, rollout stages, owners,
 * and change history.
 */

import {
  extractReportChartSeries,
  type RawReportDocument,
} from './cohorts';

export interface ExperimentVariant {
  name: string;
  weight: number;
  targeting?: Record<string, string>;
}

export interface Experiment {
  id: string;
  name: string;
  status: 'draft' | 'running' | 'paused' | 'completed';
  variants: ExperimentVariant[];
  owner: string;
}

export interface VariantReportSummary {
  variant: string;
  sampleCount: number;
  completionRate: number;
  meanDurationMs: number;
  meanCoveragePct: number;
  meanExecsPerSec: number;
  totalSeeds: number;
  outlierReportIds: string[];
}

/**
 * Computes per-variant experiment metrics directly from raw report JSON
 * documents, including labelled duration outliers per variant.
 */
export function aggregateExperimentFromReports(
  experiment: Experiment,
  reports: readonly RawReportDocument[],
  options: { zThreshold?: number } = {},
): VariantReportSummary[] {
  return experiment.variants.map((variant) => {
    const matched = reports.filter((r) => r.variant === variant.name);
    if (matched.length === 0) {
      return {
        variant: variant.name,
        sampleCount: 0,
        completionRate: 0,
        meanDurationMs: 0,
        meanCoveragePct: 0,
        meanExecsPerSec: 0,
        totalSeeds: 0,
        outlierReportIds: [],
      };
    }

    const completed = matched.filter((r) => r.status === 'completed').length;
    const durationSeries = extractReportChartSeries(matched, 'duration', options);
    const coverageSeries = extractReportChartSeries(matched, 'coveragePct', options);
    const execsSeries = extractReportChartSeries(matched, 'execsPerSec', options);
    const totalSeeds = matched.reduce(
      (sum, r) => sum + (typeof r.seedCount === 'number' && Number.isFinite(r.seedCount) ? r.seedCount : 0),
      0,
    );

    const outlierReportIds = [
      ...new Set(
        durationSeries.points
          .filter((pt) => pt.outlier)
          .map((pt) => pt.reportId),
      ),
    ];

    return {
      variant: variant.name,
      sampleCount: matched.length,
      completionRate: completed / matched.length,
      meanDurationMs: durationSeries.mean,
      meanCoveragePct: coverageSeries.mean,
      meanExecsPerSec: execsSeries.mean,
      totalSeeds,
      outlierReportIds,
    };
  });
}
