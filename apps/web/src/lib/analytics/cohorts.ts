/*
 * cohorts.ts — #2299
 * Cohort segmentation by workspace/role/environment/device with exposure
 * metrics per cohort.
 */

export interface CohortUser {
  workspace?: string;
  role?: string;
  environment?: string;
  device?: string;
  exposure?: boolean;
}

export interface Cohort {
  key: string;
  size: number;
  exposureRate: number;
}

export function segmentCohorts(users: CohortUser[]): Cohort[] {
  const buckets = new Map<string, { size: number; exposure: number }>();
  for (const u of users) {
    const key = [u.workspace, u.role, u.environment, u.device].filter(Boolean).join('/') || 'unassigned';
    const b = buckets.get(key) ?? { size: 0, exposure: 0 };
    b.size += 1;
    b.exposure += u.exposure ? 1 : 0;
    buckets.set(key, b);
  }
  return [...buckets.entries()].map(([key, b]) => ({
    key,
    size: b.size,
    exposureRate: b.size > 0 ? b.exposure / b.size : 0,
  }));
}

export interface RawReportCorpusPoint {
  ts: number;
  corpusSize?: number;
  execsPerSec?: number;
  coveragePct?: number;
}

export interface RawReportDocument {
  id: string;
  status: string;
  area?: string;
  severity?: string;
  variant?: string;
  workspace?: string;
  role?: string;
  environment?: string;
  device?: string;
  exposure?: boolean;
  consentGiven?: boolean;
  timestamp?: number;
  duration?: number;
  seedCount?: number;
  cpuInstructions?: number;
  memoryBytes?: number;
  minResourceFee?: number;
  corpusStats?: readonly RawReportCorpusPoint[];
}

export type ReportChartMetric =
  | 'corpusSize'
  | 'execsPerSec'
  | 'coveragePct'
  | 'duration'
  | 'cpuInstructions'
  | 'memoryBytes';

export type OutlierLabel = 'high-outlier' | 'low-outlier' | null;

export interface LabelledChartPoint {
  t: number;
  v: number;
  reportId: string;
  zScore: number;
  outlier: boolean;
  outlierLabel: OutlierLabel;
}

export interface ReportChartSeriesSummary {
  metric: ReportChartMetric;
  count: number;
  sum: number;
  mean: number;
  median: number;
  min: number;
  max: number;
  stdDev: number;
  outlierCount: number;
  points: LabelledChartPoint[];
}

export interface CohortReportMetrics {
  key: string;
  size: number;
  completedCount: number;
  failureRate: number;
  exposureRate: number;
  avgDurationMs: number;
  totalSeeds: number;
}

const DEFAULT_OUTLIER_Z_THRESHOLD = 2.0;

function computeMedian(sorted: readonly number[]): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Extracts a chart series directly from raw report JSON documents, computing
 * summary statistics and labelling high/low statistical outliers by z-score.
 * Empty report arrays and missing/non-finite samples are handled safely.
 */
export function extractReportChartSeries(
  reports: readonly RawReportDocument[],
  metric: ReportChartMetric,
  options: { zThreshold?: number } = {},
): ReportChartSeriesSummary {
  const zThreshold = Math.max(0.1, options.zThreshold ?? DEFAULT_OUTLIER_Z_THRESHOLD);
  const rawPoints: Array<{ t: number; v: number; reportId: string }> = [];

  for (let rIdx = 0; rIdx < reports.length; rIdx += 1) {
    const report = reports[rIdx];
    if (metric === 'corpusSize' || metric === 'execsPerSec' || metric === 'coveragePct') {
      for (const sample of report.corpusStats ?? []) {
        const value = sample[metric];
        if (typeof sample.ts === 'number' && Number.isFinite(sample.ts) && typeof value === 'number' && Number.isFinite(value)) {
          rawPoints.push({ t: sample.ts, v: value, reportId: report.id });
        }
      }
    } else {
      const value = report[metric];
      const ts = report.timestamp ?? report.corpusStats?.[0]?.ts ?? rIdx;
      if (typeof value === 'number' && Number.isFinite(value) && Number.isFinite(ts)) {
        rawPoints.push({ t: ts, v: value, reportId: report.id });
      }
    }
  }

  rawPoints.sort((a, b) => a.t - b.t || a.reportId.localeCompare(b.reportId));

  const count = rawPoints.length;
  if (count === 0) {
    return {
      metric,
      count: 0,
      sum: 0,
      mean: 0,
      median: 0,
      min: 0,
      max: 0,
      stdDev: 0,
      outlierCount: 0,
      points: [],
    };
  }

  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  const values = new Array<number>(count);
  for (let i = 0; i < count; i += 1) {
    const v = rawPoints[i].v;
    values[i] = v;
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }

  const mean = sum / count;
  const sortedValues = values.slice().sort((a, b) => a - b);
  const median = computeMedian(sortedValues);

  let varianceSum = 0;
  for (let i = 0; i < count; i += 1) {
    varianceSum += (values[i] - mean) ** 2;
  }
  const stdDev = count > 1 ? Math.sqrt(varianceSum / count) : 0;

  let outlierCount = 0;
  const points: LabelledChartPoint[] = rawPoints.map((pt) => {
    const zScore = stdDev === 0 ? 0 : (pt.v - mean) / stdDev;
    const isOutlier = stdDev > 0 && Math.abs(zScore) >= zThreshold;
    const outlierLabel: OutlierLabel = isOutlier
      ? zScore > 0
        ? 'high-outlier'
        : 'low-outlier'
      : null;
    if (isOutlier) outlierCount += 1;
    return {
      t: pt.t,
      v: pt.v,
      reportId: pt.reportId,
      zScore,
      outlier: isOutlier,
      outlierLabel,
    };
  });

  return {
    metric,
    count,
    sum,
    mean,
    median,
    min,
    max,
    stdDev,
    outlierCount,
    points,
  };
}

/**
 * Aggregates raw report documents into segmented cohort metrics.
 */
export function aggregateCohortReports(
  reports: readonly RawReportDocument[],
): CohortReportMetrics[] {
  if (reports.length === 0) return [];
  const buckets = new Map<
    string,
    {
      size: number;
      completed: number;
      failed: number;
      exposed: number;
      durationSum: number;
      durationCount: number;
      totalSeeds: number;
    }
  >();

  for (const report of reports) {
    const key =
      [report.workspace, report.role, report.environment, report.device]
        .filter(Boolean)
        .join('/') ||
      report.area ||
      'unassigned';
    const b = buckets.get(key) ?? {
      size: 0,
      completed: 0,
      failed: 0,
      exposed: 0,
      durationSum: 0,
      durationCount: 0,
      totalSeeds: 0,
    };
    b.size += 1;
    if (report.status === 'completed') b.completed += 1;
    if (report.status === 'failed' || report.status === 'crashed') b.failed += 1;
    if (report.exposure) b.exposed += 1;
    if (typeof report.duration === 'number' && Number.isFinite(report.duration)) {
      b.durationSum += report.duration;
      b.durationCount += 1;
    }
    if (typeof report.seedCount === 'number' && Number.isFinite(report.seedCount)) {
      b.totalSeeds += report.seedCount;
    }
    buckets.set(key, b);
  }

  return [...buckets.entries()].map(([key, b]) => ({
    key,
    size: b.size,
    completedCount: b.completed,
    failureRate: b.size > 0 ? b.failed / b.size : 0,
    exposureRate: b.size > 0 ? b.exposed / b.size : 0,
    avgDurationMs: b.durationCount > 0 ? b.durationSum / b.durationCount : 0,
    totalSeeds: b.totalSeeds,
  }));
}
