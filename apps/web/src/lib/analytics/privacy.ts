/*
 * privacy.ts — #2299
 * Privacy-by-design helpers: consent/opt-out, PII minimization and
 * aggregation thresholds.
 */

export function hasUserConsent(user: { consentGiven?: boolean }): boolean {
  return user.consentGiven === true;
}

export function aggregationThreshold(value = 10): number {
  return Math.max(1, Math.floor(value));
}

/**
 * Filters raw report documents to those with explicit user consent.
 */
export function filterConsentedReports<T extends { consentGiven?: boolean }>(
  reports: readonly T[],
): T[] {
  return reports.filter((report) => hasUserConsent(report));
}

export interface ThresholdedAggregationResult<T> {
  visible: T[];
  suppressedCount: number;
  suppressedTotalSize: number;
}

/**
 * Enforces a k-anonymity aggregation threshold on cohort/report buckets.
 * Buckets smaller than `threshold` are suppressed from output while tracking
 * suppressed counts and total suppressed size for auditability.
 */
export function applyAggregationThreshold<T extends { size: number }>(
  buckets: readonly T[],
  minBucketSize = 10,
): ThresholdedAggregationResult<T> {
  const threshold = aggregationThreshold(minBucketSize);
  const visible: T[] = [];
  let suppressedCount = 0;
  let suppressedTotalSize = 0;

  for (const bucket of buckets) {
    if (bucket.size >= threshold) {
      visible.push(bucket);
    } else {
      suppressedCount += 1;
      suppressedTotalSize += Math.max(0, bucket.size);
    }
  }

  return { visible, suppressedCount, suppressedTotalSize };
}
