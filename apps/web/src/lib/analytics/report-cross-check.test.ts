import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lttb, minMaxBuckets } from '@/components/charts/transforms/downsample';
import { normalizeSeries, stdDev as chartStdDev } from '@/components/charts/transforms/normalize';
import {
  aggregateCohortReports,
  extractReportChartSeries,
  segmentCohorts,
  type RawReportDocument,
} from './cohorts';
import {
  aggregateExperimentFromReports,
  type Experiment,
} from './experimentation';
import {
  aggregationThreshold,
  applyAggregationThreshold,
  filterConsentedReports,
  hasUserConsent,
} from './privacy';

/**
 * Independent reference statistics calculator computed directly from raw numeric
 * arrays (no shared implementation with `cohorts.ts` or `normalize.ts`).
 */
function independentStats(values: readonly number[]) {
  const n = values.length;
  if (n === 0) {
    return { count: 0, sum: 0, mean: 0, median: 0, min: 0, max: 0, stdDev: 0 };
  }
  const sum = values.reduce((acc, v) => acc + v, 0);
  const mean = sum / n;
  const sorted = [...values].sort((a, b) => a - b);
  const median =
    n % 2 === 1
      ? sorted[(n - 1) / 2]
      : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const min = sorted[0];
  const max = sorted[n - 1];
  const variance = values.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / n;
  const stdDev = n > 1 ? Math.sqrt(variance) : 0;
  return { count: n, sum, mean, median, min, max, stdDev };
}

function loadRawRichCorpusReport(): RawReportDocument {
  const rawJson = readFileSync(
    join(process.cwd(), 'src', 'fixtures', 'rich-corpus-run.json'),
    'utf8',
  );
  return JSON.parse(rawJson) as RawReportDocument;
}

describe('Analytics cross-check against raw report JSON documents (#2582 / HRD-122)', () => {
  describe('Independent cross-check against real raw report JSON (rich-corpus-run.json)', () => {
    const rawReport = loadRawRichCorpusReport();
    const rawSamples = rawReport.corpusStats ?? [];

    for (const metric of ['corpusSize', 'execsPerSec', 'coveragePct'] as const) {
      it(`matches independently computed ${metric} series, summary stats, and chart transforms`, () => {
        const expectedValues = rawSamples.map((s) => s[metric] as number);
        const expected = independentStats(expectedValues);

        const series = extractReportChartSeries([rawReport], metric);

        expect(series.count).toBe(expected.count);
        expect(series.sum).toBeCloseTo(expected.sum, 10);
        expect(series.mean).toBeCloseTo(expected.mean, 10);
        expect(series.median).toBeCloseTo(expected.median, 10);
        expect(series.min).toBe(expected.min);
        expect(series.max).toBe(expected.max);
        expect(series.stdDev).toBeCloseTo(expected.stdDev, 10);
        expect(series.points.map((p) => p.v)).toEqual(expectedValues);

        // Cross-check z-scores against independent mean/stdDev AND chart normalizeSeries('zscore').
        const chartPoints = series.points.map((p) => ({ t: p.t, v: p.v }));
        const normalizedZ = normalizeSeries(chartPoints, 'zscore');
        expect(chartStdDev(expectedValues)).toBeCloseTo(expected.stdDev, 10);
        for (let i = 0; i < expectedValues.length; i += 1) {
          const expectedZ = (expectedValues[i] - expected.mean) / expected.stdDev;
          expect(series.points[i].zScore).toBeCloseTo(expectedZ, 10);
          expect(normalizedZ[i].v).toBeCloseTo(expectedZ, 10);
        }

        // Cross-check percent and index normalization against hand-computed formulas.
        const base = expectedValues[0];
        const normalizedPct = normalizeSeries(chartPoints, 'percent');
        const normalizedIdx = normalizeSeries(chartPoints, 'index');
        for (let i = 0; i < expectedValues.length; i += 1) {
          expect(normalizedPct[i].v).toBeCloseTo(((expectedValues[i] - base) / Math.abs(base)) * 100, 10);
          expect(normalizedIdx[i].v).toBeCloseTo((expectedValues[i] / base) * 100, 10);
        }

        // Cross-check downsampling bounds and endpoint preservation.
        const downsampled = lttb(chartPoints, 6);
        expect(downsampled.points).toHaveLength(6);
        expect(downsampled.points[0]).toEqual(chartPoints[0]);
        expect(downsampled.points[5]).toEqual(chartPoints[chartPoints.length - 1]);

        const minMax = minMaxBuckets(chartPoints, 4);
        const minMaxValues = minMax.points.map((p) => p.v);
        expect(Math.min(...minMaxValues)).toBe(expected.min);
        expect(Math.max(...minMaxValues)).toBe(expected.max);
      });
    }

    it('matches hand-computed report-level resource metrics (duration, cpuInstructions, memoryBytes)', () => {
      const durationSeries = extractReportChartSeries([rawReport], 'duration');
      const cpuSeries = extractReportChartSeries([rawReport], 'cpuInstructions');
      const memSeries = extractReportChartSeries([rawReport], 'memoryBytes');

      expect(durationSeries.sum).toBe(3_600_000);
      expect(durationSeries.mean).toBe(3_600_000);
      expect(cpuSeries.sum).toBe(154_890_234);
      expect(memSeries.sum).toBe(48_920_194);
    });
  });

  describe('Multi-report cohort and experiment cross-checks', () => {
    const multiReports: RawReportDocument[] = [
      {
        id: 'rep-1',
        status: 'completed',
        workspace: 'core',
        role: 'maintainer',
        environment: 'prod',
        device: 'linux',
        variant: 'control',
        exposure: true,
        consentGiven: true,
        timestamp: 1_700_000_000_000,
        duration: 1_000,
        seedCount: 500,
        corpusStats: [{ ts: 1_700_000_000_000, coveragePct: 40, execsPerSec: 1_000 }],
      },
      {
        id: 'rep-2',
        status: 'failed',
        workspace: 'core',
        role: 'maintainer',
        environment: 'prod',
        device: 'linux',
        variant: 'control',
        exposure: false,
        consentGiven: true,
        timestamp: 1_700_000_010_000,
        duration: 3_000,
        seedCount: 1_500,
        corpusStats: [{ ts: 1_700_000_010_000, coveragePct: 60, execsPerSec: 2_000 }],
      },
      {
        id: 'rep-3',
        status: 'completed',
        workspace: 'token',
        role: 'analyst',
        environment: 'staging',
        device: 'macos',
        variant: 'treatment',
        exposure: true,
        consentGiven: true,
        timestamp: 1_700_000_020_000,
        duration: 2_000,
        seedCount: 800,
        corpusStats: [{ ts: 1_700_000_020_000, coveragePct: 80, execsPerSec: 3_000 }],
      },
      {
        id: 'rep-4',
        status: 'completed',
        workspace: 'token',
        role: 'analyst',
        environment: 'staging',
        device: 'macos',
        variant: 'treatment',
        exposure: true,
        consentGiven: false,
        timestamp: 1_700_000_030_000,
        duration: 4_000,
        seedCount: 1_200,
        corpusStats: [{ ts: 1_700_000_030_000, coveragePct: 90, execsPerSec: 5_000 }],
      },
    ];

    it('computes exact cohort metrics matching hand-computed values from raw reports', () => {
      const cohorts = aggregateCohortReports(multiReports);
      expect(cohorts).toHaveLength(2);

      const core = cohorts.find((c) => c.key === 'core/maintainer/prod/linux');
      expect(core).toEqual({
        key: 'core/maintainer/prod/linux',
        size: 2,
        completedCount: 1,
        failureRate: 0.5, // 1 failed of 2
        exposureRate: 0.5, // 1 exposed of 2
        avgDurationMs: 2_000, // (1000 + 3000) / 2
        totalSeeds: 2_000, // 500 + 1500
      });

      const token = cohorts.find((c) => c.key === 'token/analyst/staging/macos');
      expect(token).toEqual({
        key: 'token/analyst/staging/macos',
        size: 2,
        completedCount: 2,
        failureRate: 0,
        exposureRate: 1,
        avgDurationMs: 3_000, // (2000 + 4000) / 2
        totalSeeds: 2_000, // 800 + 1200
      });

      // Cross-check against segmentCohorts exposureRate parity.
      const userCohorts = segmentCohorts(multiReports);
      expect(userCohorts.find((c) => c.key === 'core/maintainer/prod/linux')?.exposureRate).toBe(0.5);
      expect(userCohorts.find((c) => c.key === 'token/analyst/staging/macos')?.exposureRate).toBe(1);
    });

    it('computes exact experiment variant summaries from raw reports', () => {
      const experiment: Experiment = {
        id: 'exp-mutator-v2',
        name: 'Havoc Mutator v2',
        status: 'running',
        owner: 'fuzz-team',
        variants: [
          { name: 'control', weight: 50 },
          { name: 'treatment', weight: 50 },
          { name: 'unused-variant', weight: 0 },
        ],
      };

      const summaries = aggregateExperimentFromReports(experiment, multiReports);
      expect(summaries).toHaveLength(3);

      expect(summaries[0]).toMatchObject({
        variant: 'control',
        sampleCount: 2,
        completionRate: 0.5,
        meanDurationMs: 2_000,
        meanCoveragePct: 50, // (40 + 60) / 2
        meanExecsPerSec: 1_500, // (1000 + 2000) / 2
        totalSeeds: 2_000,
      });

      expect(summaries[1]).toMatchObject({
        variant: 'treatment',
        sampleCount: 2,
        completionRate: 1,
        meanDurationMs: 3_000,
        meanCoveragePct: 85, // (80 + 90) / 2
        meanExecsPerSec: 4_000, // (3000 + 5000) / 2
        totalSeeds: 2_000,
      });

      expect(summaries[2]).toEqual({
        variant: 'unused-variant',
        sampleCount: 0,
        completionRate: 0,
        meanDurationMs: 0,
        meanCoveragePct: 0,
        meanExecsPerSec: 0,
        totalSeeds: 0,
        outlierReportIds: [],
      });
    });

    it('enforces privacy consent filtering and k-anonymity aggregation thresholds', () => {
      expect(hasUserConsent({ consentGiven: true })).toBe(true);
      expect(hasUserConsent({ consentGiven: false })).toBe(false);
      expect(hasUserConsent({})).toBe(false);
      expect(aggregationThreshold(10)).toBe(10);

      const consented = filterConsentedReports(multiReports);
      expect(consented.map((r) => r.id)).toEqual(['rep-1', 'rep-2', 'rep-3']);

      const thresholded = applyAggregationThreshold(
        [
          { key: 'large-cohort', size: 25 },
          { key: 'small-cohort-a', size: 3 },
          { key: 'small-cohort-b', size: 6 },
        ],
        10,
      );
      expect(thresholded.visible).toEqual([{ key: 'large-cohort', size: 25 }]);
      expect(thresholded.suppressedCount).toBe(2);
      expect(thresholded.suppressedTotalSize).toBe(9);
    });
  });

  describe('Outlier labelling on raw report series and experiments', () => {
    it('labels high outliers and low outliers accurately without mislabelling normal points', () => {
      // 10 baseline points around 1000 + 1 extreme high outlier at 25_000.
      const highOutlierReport: RawReportDocument = {
        id: 'rep-high-outlier',
        status: 'completed',
        corpusStats: [
          ...Array.from({ length: 10 }, (_, i) => ({
            ts: 1_700_000_000_000 + i * 1_000,
            execsPerSec: 1_000 + (i % 3) * 10,
          })),
          { ts: 1_700_000_010_000, execsPerSec: 25_000 },
        ],
      };

      const highSeries = extractReportChartSeries([highOutlierReport], 'execsPerSec');
      expect(highSeries.outlierCount).toBe(1);
      const flaggedHigh = highSeries.points.filter((p) => p.outlier);
      expect(flaggedHigh).toHaveLength(1);
      expect(flaggedHigh[0].v).toBe(25_000);
      expect(flaggedHigh[0].outlierLabel).toBe('high-outlier');
      expect(highSeries.points.filter((p) => !p.outlier).every((p) => p.outlierLabel === null)).toBe(true);

      // 10 baseline points around 5000 + 1 extreme low outlier at 10.
      const lowOutlierReport: RawReportDocument = {
        id: 'rep-low-outlier',
        status: 'completed',
        corpusStats: [
          ...Array.from({ length: 10 }, (_, i) => ({
            ts: 1_700_000_100_000 + i * 1_000,
            execsPerSec: 5_000 + (i % 2) * 20,
          })),
          { ts: 1_700_000_110_000, execsPerSec: 10 },
        ],
      };

      const lowSeries = extractReportChartSeries([lowOutlierReport], 'execsPerSec');
      expect(lowSeries.outlierCount).toBe(1);
      const flaggedLow = lowSeries.points.filter((p) => p.outlier);
      expect(flaggedLow).toHaveLength(1);
      expect(flaggedLow[0].v).toBe(10);
      expect(flaggedLow[0].outlierLabel).toBe('low-outlier');
    });

    it('surfaces outlier report IDs inside experiment variant summaries', () => {
      const reports: RawReportDocument[] = [
        ...Array.from({ length: 9 }, (_, i) => ({
          id: `normal-${i}`,
          status: 'completed',
          variant: 'treatment',
          timestamp: 1_700_000_000_000 + i * 1_000,
          duration: 1_000 + i * 5,
        })),
        {
          id: 'spike-report',
          status: 'completed',
          variant: 'treatment',
          timestamp: 1_700_000_009_000,
          duration: 90_000,
        },
      ];

      const experiment: Experiment = {
        id: 'exp-outliers',
        name: 'Duration Outlier Check',
        status: 'running',
        owner: 'perf-team',
        variants: [{ name: 'treatment', weight: 100 }],
      };

      const [summary] = aggregateExperimentFromReports(experiment, reports);
      expect(summary.outlierReportIds).toEqual(['spike-report']);
    });
  });

  describe('Boundary datasets and empty report handling', () => {
    it('handles empty report arrays and reports with empty/missing corpusStats without NaN', () => {
      const emptySeries = extractReportChartSeries([], 'execsPerSec');
      expect(emptySeries).toEqual({
        metric: 'execsPerSec',
        count: 0,
        sum: 0,
        mean: 0,
        median: 0,
        min: 0,
        max: 0,
        stdDev: 0,
        outlierCount: 0,
        points: [],
      });

      const emptyStatsReport: RawReportDocument = {
        id: 'rep-empty',
        status: 'completed',
        corpusStats: [],
      };
      const fromEmptyReport = extractReportChartSeries([emptyStatsReport], 'coveragePct');
      expect(fromEmptyReport.count).toBe(0);
      expect(fromEmptyReport.points).toEqual([]);
      expect(Number.isNaN(fromEmptyReport.mean)).toBe(false);

      expect(aggregateCohortReports([])).toEqual([]);
      expect(segmentCohorts([])).toEqual([]);
    });

    it('handles single-point, constant-value, and all-zero boundary datasets cleanly', () => {
      const singlePoint: RawReportDocument = {
        id: 'rep-single',
        status: 'completed',
        corpusStats: [{ ts: 1_700_000_000_000, coveragePct: 42.5 }],
      };
      const single = extractReportChartSeries([singlePoint], 'coveragePct');
      expect(single.count).toBe(1);
      expect(single.mean).toBe(42.5);
      expect(single.median).toBe(42.5);
      expect(single.min).toBe(42.5);
      expect(single.max).toBe(42.5);
      expect(single.stdDev).toBe(0);
      expect(single.outlierCount).toBe(0);
      expect(single.points[0].zScore).toBe(0);
      expect(single.points[0].outlier).toBe(false);
      expect(single.points[0].outlierLabel).toBeNull();

      // Constant values have zero variance -> zero false-positive outliers.
      const constantReport: RawReportDocument = {
        id: 'rep-constant',
        status: 'completed',
        corpusStats: Array.from({ length: 8 }, (_, i) => ({
          ts: 1_700_000_000_000 + i * 1_000,
          execsPerSec: 0,
        })),
      };
      const constant = extractReportChartSeries([constantReport], 'execsPerSec');
      expect(constant.stdDev).toBe(0);
      expect(constant.outlierCount).toBe(0);

      // All-zero series normalized to percent/index must produce finite numbers (never NaN/Infinity).
      const zeroPoints = constant.points.map((p) => ({ t: p.t, v: p.v }));
      const pctZero = normalizeSeries(zeroPoints, 'percent');
      const idxZero = normalizeSeries(zeroPoints, 'index');
      expect(pctZero.every((p) => Number.isFinite(p.v) && p.v === 0)).toBe(true);
      expect(idxZero.every((p) => Number.isFinite(p.v) && p.v === 100)).toBe(true);
    });
  });
});
