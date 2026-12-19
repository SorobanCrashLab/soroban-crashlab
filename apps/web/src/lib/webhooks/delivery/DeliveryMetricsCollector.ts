/**
 * Delivery observability (#2200): latency percentiles, success rate and
 * error categorisation, globally and per endpoint.
 *
 * Bounded ring buffers keep memory flat in long-running workers; percentiles
 * use the nearest-rank method so small test samples behave predictably.
 */

export type DeliveryErrorCategory =
  | 'timeout'
  | 'network'
  | 'rate_limited'
  | 'server_error'
  | 'client_error'
  | 'unknown';

export interface DeliveryObservation {
  endpoint: string;
  eventType?: string;
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  error?: string;
}

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  avg: number;
}

export interface DeliveryMetricsSnapshot {
  total: number;
  succeeded: number;
  failed: number;
  successRate: number;
  latency: LatencySummary;
  errorsByCategory: Record<DeliveryErrorCategory, number>;
}

export interface EndpointMetricsSnapshot extends DeliveryMetricsSnapshot {
  endpoint: string;
}

export function classifyDeliveryError(input: {
  statusCode?: number;
  error?: string;
}): DeliveryErrorCategory {
  if (input.statusCode !== undefined) {
    if (input.statusCode === 429) return 'rate_limited';
    if (input.statusCode >= 500) return 'server_error';
    if (input.statusCode >= 400) return 'client_error';
    return 'unknown';
  }
  const message = (input.error ?? '').toLowerCase();
  if (message.includes('timeout') || message.includes('abort')) return 'timeout';
  if (message) return 'network';
  return 'unknown';
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const clamped = Math.min(100, Math.max(0, p));
  const rank = Math.ceil((clamped / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

function emptyErrors(): Record<DeliveryErrorCategory, number> {
  return {
    timeout: 0,
    network: 0,
    rate_limited: 0,
    server_error: 0,
    client_error: 0,
    unknown: 0,
  };
}

interface Bucket {
  total: number;
  succeeded: number;
  failed: number;
  latencies: number[];
  errors: Record<DeliveryErrorCategory, number>;
}

function newBucket(): Bucket {
  return { total: 0, succeeded: 0, failed: 0, latencies: [], errors: emptyErrors() };
}

function snapshotBucket(bucket: Bucket): DeliveryMetricsSnapshot {
  const sorted = [...bucket.latencies].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    total: bucket.total,
    succeeded: bucket.succeeded,
    failed: bucket.failed,
    successRate: bucket.total === 0 ? 0 : bucket.succeeded / bucket.total,
    latency: {
      count: sorted.length,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      max: sorted.length === 0 ? 0 : sorted[sorted.length - 1],
      avg: sorted.length === 0 ? 0 : Math.round(sum / sorted.length),
    },
    errorsByCategory: { ...bucket.errors },
  };
}

export class DeliveryMetricsCollector {
  private readonly maxSamplesPerEndpoint: number;
  private readonly global = newBucket();
  private readonly perEndpoint = new Map<string, Bucket>();

  constructor(maxSamplesPerEndpoint = 1_000) {
    this.maxSamplesPerEndpoint = Math.max(1, maxSamplesPerEndpoint);
  }

  record(observation: DeliveryObservation): void {
    const latency = Math.max(0, observation.latencyMs);
    const buckets = [this.global];
    let endpointBucket = this.perEndpoint.get(observation.endpoint);
    if (!endpointBucket) {
      endpointBucket = newBucket();
      this.perEndpoint.set(observation.endpoint, endpointBucket);
    }
    buckets.push(endpointBucket);

    for (const bucket of buckets) {
      bucket.total += 1;
      bucket.latencies.push(latency);
      if (bucket.latencies.length > this.maxSamplesPerEndpoint) {
        bucket.latencies.shift();
      }
      if (observation.ok) {
        bucket.succeeded += 1;
      } else {
        bucket.failed += 1;
        const category = classifyDeliveryError({
          statusCode: observation.statusCode,
          error: observation.error,
        });
        bucket.errors[category] += 1;
      }
    }
  }

  endpointSnapshot(endpoint: string): EndpointMetricsSnapshot {
    const bucket = this.perEndpoint.get(endpoint) ?? newBucket();
    return { endpoint, ...snapshotBucket(bucket) };
  }

  snapshot(): DeliveryMetricsSnapshot {
    return snapshotBucket(this.global);
  }

  endpoints(): string[] {
    return Array.from(this.perEndpoint.keys());
  }

  reset(): void {
    Object.assign(this.global, newBucket());
    this.perEndpoint.clear();
  }
}
