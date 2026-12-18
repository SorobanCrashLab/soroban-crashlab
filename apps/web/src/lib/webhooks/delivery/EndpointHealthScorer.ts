/**
 * Composite endpoint health score (#2200).
 *
 * Combines delivery success rate, tail latency and circuit state into a
 * 0-100 score and a coarse status used by the webhook dashboard:
 *
 *   score = 70 * successRate + 30 * latencyScore - circuitPenalty
 *
 *   latencyScore = 1                     when p95 <= 1s
 *                = 1 - (p95 - 1s) / 9s   for 1s < p95 < 10s
 *                = 0                     when p95 >= 10s
 *   circuitPenalty = open ? 20 : half-open ? 10 : 0
 *
 * Endpoints with no samples yet are reported as "unknown" with score 100
 * so a newly added endpoint is not hidden from the table.
 */

import type { DeliveryMetricsSnapshot } from './DeliveryMetricsCollector';
import type { CircuitState } from './CircuitBreaker';

export type EndpointHealthStatus = 'healthy' | 'degraded' | 'unhealthy' | 'unknown';

export interface EndpointHealthScore {
  score: number;
  status: EndpointHealthStatus;
  components: {
    successRate: number;
    latencyScore: number;
    circuitPenalty: number;
  };
}

export function computeLatencyScore(p95Ms: number): number {
  if (p95Ms <= 1_000) return 1;
  if (p95Ms >= 10_000) return 0;
  return 1 - (p95Ms - 1_000) / 9_000;
}

export function scoreEndpointHealth(
  metrics: DeliveryMetricsSnapshot,
  circuitState: CircuitState = 'closed',
): EndpointHealthScore {
  const circuitPenalty = circuitState === 'open' ? 20 : circuitState === 'half-open' ? 10 : 0;
  if (metrics.total === 0) {
    return {
      score: 100 - circuitPenalty,
      status: 'unknown',
      components: { successRate: 1, latencyScore: 1, circuitPenalty },
    };
  }

  const successRate = metrics.successRate;
  const latencyScore = computeLatencyScore(metrics.latency.p95);
  const raw = 70 * successRate + 30 * latencyScore - circuitPenalty;
  const score = Math.round(Math.min(100, Math.max(0, raw)));

  let status: EndpointHealthStatus;
  if (score >= 90 && circuitState === 'closed') status = 'healthy';
  else if (score >= 60) status = 'degraded';
  else status = 'unhealthy';

  return {
    score,
    status,
    components: { successRate, latencyScore, circuitPenalty },
  };
}
